import { Database } from "bun:sqlite";
import {
  existsSync,
  mkdtempSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { Schema } from "effect";

import { InstallationEvidence } from "../src/hosts/installation.ts";
import { ProvisioningState } from "../src/hosts/provision-installation.ts";

export const Snapshot = Schema.Struct({
  inventory: InstallationEvidence,
  control: ProvisioningState,
});

const transferred = "retained";
const serial = "laranja-provision-";
const parked = "transferring";

// A second file records continuity from creation. Withdrawal can consume
// it even when a new transfer record cannot be written.
const custody = "custody";
const hasAdmission = (root: string) =>
  existsSync(join(root, custody)) && existsSync(join(root, "admitted"));
function removeCustody(root: string, remove: (path: string) => void) {
  try {
    rmSync(join(root, custody), { force: true });
  } finally {
    remove(join(root, "admitted"));
  }
}

type Supervisor = {
  current?: InstallationJournal;
  transferring?: boolean;
  readonly root: string;
  readonly removeAdmission: (path: string) => void;
  readonly admission: { retired: boolean };
  readonly release?: () => void;
  readonly singleUse?: boolean;
  readonly compare?: (
    db: InstallationJournal,
    snapshot: typeof Snapshot.Type,
  ) => void;
};

// A private temporary directory models the separately trusted supervisor.
// Only a fresh installation receives admission. Reopen never issues it.
export class InstallationJournal extends Database {
  private readonly marker: string;
  private readonly supervisor: Supervisor;
  private readonly owner: boolean;
  private readonly diagnostic: boolean;
  private closed = false;
  private inspections = 0;
  private stopReplay: (() => void) | undefined;
  private constructor(supervisor: Supervisor, owner: boolean) {
    const { root } = supervisor;
    const diagnostic =
      supervisor.admission.retired &&
      (supervisor.transferring === true ||
        supervisor.singleUse === true ||
        supervisor.release !== undefined);
    super(
      join(root, "installation.sqlite"),
      diagnostic ? { readonly: true } : { readwrite: true, create: owner },
    );
    this.supervisor = supervisor;
    this.owner = owner;
    this.diagnostic = diagnostic;
    this.marker = join(root, "admitted");
    if (owner) {
      writeFileSync(join(root, custody), "", { flag: "wx", mode: 0o600 });
      writeFileSync(this.marker, "", { flag: "wx", mode: 0o600 });
    }
    supervisor.current = this;
  }
  static fresh(
    removeAdmission = (path: string) => rmSync(path, { force: true }),
  ) {
    return new InstallationJournal(
      {
        root: mkdtempSync(join(tmpdir(), serial)),
        admission: { retired: false },
        removeAdmission,
      },
      true,
    );
  }
  // Original provisioning journals allow serial bootstrap launches. Once
  // transferred, only the supervisor's single child may consume its permit.
  static forLauncher(permit?: string) {
    const root = process.cwd();
    const interrupted = existsSync(join(root, parked));
    const singleUse =
      !basename(root).startsWith(serial) || interrupted || !hasAdmission(root);
    const admission = { retired: singleUse };
    if (
      basename(root) === transferred &&
      !interrupted &&
      permit &&
      /^attempt-[a-zA-Z0-9]{6}$/.test(permit)
    ) {
      try {
        rmdirSync(join(root, permit));
        // Consume even a refused permit so restoring a missing marker
        // cannot create a second opportunity to open a writable journal.
        if (hasAdmission(root)) admission.retired = false;
        else rmSync(join(root, custody), { force: true });
      } catch {
        // Missing or already consumed. The open is diagnostic only.
      }
    }
    return new InstallationJournal(
      {
        root,
        admission,
        singleUse,
        removeAdmission: (path) => rmSync(path, { force: true }),
      },
      false,
    );
  }
  // Move the closed journal and its existing admission together. The
  // operator owns the only mutable copy. Attachments have distinct
  // identities but share the surviving operator's withdrawal decision.
  transfer(
    cleanup = (directory: string) =>
      rmSync(directory, { recursive: true, force: true }),
    move: (from: string, to: string) => void = renameSync,
  ) {
    if (!this.owner || this.closed || this.inTransaction)
      throw new Error("cannot transfer installation");
    // Record transfer intent before checking the marker. Even a missing
    // marker followed by restoration must leave serial launches stopped.
    this.supervisor.transferring = true;
    const intent = join(this.supervisor.root, parked);
    try {
      writeFileSync(intent, "", { flag: "wx", mode: 0o600 });
      if (!this.admitted()) throw new Error("cannot transfer installation");
      renameSync(this.marker, intent);
    } catch (error) {
      this.retire();
      throw error;
    }
    this.supervisor.admission.retired = true;
    this.close();
    const directory = mkdtempSync(join(tmpdir(), "laranja-operator-"));
    const root = join(directory, transferred);
    try {
      move(this.supervisor.root, root);
    } catch (error) {
      rmdirSync(directory);
      throw error;
    }
    try {
      renameSync(join(root, parked), join(root, "admitted"));
    } catch (cause) {
      // The moved journal is the only copy. Tell its operator where
      // to inspect it without issuing admission or cleaning it up.
      throw new Error("Unadmitted installation retained at " + root, { cause });
    }
    const removeAdmission = (path: string) => rmSync(path, { force: true });
    const admission = { retired: false };
    let active: InstallationJournal | undefined;
    let launch: "initial" | "running" | "finished" = "initial";
    const withdraw = () => {
      admission.retired = true;
      removeCustody(root, removeAdmission);
    };
    return {
      filename: join(root, "installation.sqlite"),
      launch<A>(run: (root: string, permit: string) => A) {
        if (active || launch !== "initial" || admission.retired)
          throw new Error("cannot launch child");
        launch = "running";
        try {
          if (!hasAdmission(root)) throw new Error("missing admission");
          const permit = mkdtempSync(join(root, "attempt-"));
          try {
            return run(root, basename(permit));
          } finally {
            if (existsSync(permit)) rmdirSync(permit);
          }
        } catch (error) {
          withdraw();
          throw error;
        } finally {
          launch = "finished";
        }
      },
      // Only a live connection issued here can use this operator's evidence.
      owns(connection: InstallationJournal) {
        return !admission.retired && active === connection;
      },
      attach(
        compare: NonNullable<Supervisor["compare"]> | "manual-comparison",
      ) {
        if (active || launch === "running")
          throw new Error("operator journal in use");
        if (compare !== "manual-comparison" && typeof compare !== "function")
          throw new Error("operator comparison required");
        if (!hasAdmission(root)) admission.retired = true;
        const supervisor: Supervisor = {
          root,
          admission,
          removeAdmission,
          ...(compare !== "manual-comparison" && { compare }),
          release() {
            if (active?.supervisor === supervisor) active = undefined;
          },
        };
        try {
          const connection = new InstallationJournal(supervisor, false);
          active = connection;
          return connection;
        } catch (error) {
          // A surviving admission file cannot resolve loss of the journal.
          withdraw();
          throw error;
        }
      },
      [Symbol.dispose]() {
        try {
          withdraw();
        } catch {
          // A failed unlink cannot reverse withdrawal or skip cleanup.
        }
        try {
          active?.close();
        } finally {
          cleanup(directory);
        }
      },
    };
  }
  // Reopening retains the same independent admission. A second fresh
  // journal cannot establish custody by copying a matching snapshot.
  sameAdmission(other: InstallationJournal) {
    return this.supervisor === other.supervisor;
  }
  // An operator attachment requires independent comparison, even if
  // all stored bytes match the initial installation again.
  get requiresComparison() {
    return this.supervisor.release !== undefined;
  }
  compare(snapshot: typeof Snapshot.Type) {
    this.supervisor.compare?.(this, snapshot);
  }
  withdrawAttachment() {
    if (
      !this.requiresComparison ||
      this.closed ||
      this.supervisor.admission.retired
    )
      return;
    try {
      this.withdraw();
    } catch {
      // The surviving supervisor refuses even when no disk trace is possible.
    }
  }
  get isClosed() {
    return this.closed;
  }
  admitted() {
    if (this.supervisor.admission.retired || this.supervisor.current !== this)
      return false;
    if (hasAdmission(this.supervisor.root)) return true;
    if (this.supervisor.singleUse) {
      this.retire();
      return false;
    }
    // A missing marker on the live attachment is a withdrawal, even for
    // an ordinary read. Restoring the file cannot reverse that observation.
    this.withdrawAttachment();
    return false;
  }
  // The admitted operator retains one final comparison on this connection
  // even if an overlapping read withdraws ordinary access. Closing the
  // connection consumes that right before a successor can open.
  holdReplay(stop: () => void, compare: () => void) {
    if (!this.requiresComparison) return;
    if (!this.admitted()) throw new Error("replay admission lost");
    if (this.stopReplay) throw new Error("replay already in progress");
    this.stopReplay = stop;
    return () => {
      if (this.stopReplay !== stop) throw new Error("replay connection lost");
      this.stopReplay = undefined;
      this.inspect(compare);
    };
  }
  // A failed synchronous inspection on the active attachment withdraws
  // admission for this supervisor. Keep the connection for diagnosis.
  inspect<A>(read: () => A) {
    if (!this.requiresComparison) return read();
    this.inspections++;
    try {
      return read();
    } catch (error) {
      this.withdrawAttachment();
      throw error;
    } finally {
      this.inspections--;
    }
  }
  private withdraw() {
    // All connections share the refusal even if file removal throws.
    this.supervisor.admission.retired = true;
    if (!this.diagnostic)
      removeCustody(this.supervisor.root, this.supervisor.removeAdmission);
  }
  retire() {
    // Never let an expired attachment retire a live successor.
    if (this.supervisor.current !== this) return;
    try {
      this.withdraw();
    } finally {
      this.close();
    }
  }
  override close(throwOnError?: boolean) {
    if (this.closed) return;
    const stop = this.stopReplay;
    this.stopReplay = undefined;
    if (this.inspections > 0 || stop) this.withdrawAttachment();
    try {
      // The rehearsal accepts only abrupt child loss, never a cooperative
      // close. Withdraw before the child releases its single-use admission.
      if (this.supervisor.singleUse && !this.supervisor.admission.retired)
        this.withdraw();
      // A held replay cannot finish on a replacement attachment.
      if (stop && !this.inTransaction) stop();
    } finally {
      if (!this.closed) {
        super.close(throwOnError);
        this.closed = true;
        // A serial writer may still need to stop a lost commit after
        // close. Reopening transfers that right to its successor.
        if (this.requiresComparison || this.supervisor.singleUse)
          delete this.supervisor.current;
        this.supervisor.release?.();
      }
    }
  }
  reopen() {
    if (this.requiresComparison || this.supervisor.singleUse)
      throw new Error("operator comparison required");
    this.close();
    return new InstallationJournal(this.supervisor, false);
  }
  override [Symbol.dispose]() {
    this.close();
    if (this.owner)
      rmSync(this.supervisor.root, { recursive: true, force: true });
  }
}
