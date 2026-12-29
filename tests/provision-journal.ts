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

const transferred = "retained";

type Supervisor = {
  readonly root: string;
  readonly removeAdmission: (path: string) => void;
  readonly admission: { retired: boolean };
  readonly release?: () => void;
  readonly singleUse?: boolean;
};

// A private temporary directory models the separately trusted supervisor.
// Only a fresh installation receives admission. Reopen never issues it.
export class InstallationJournal extends Database {
  private readonly marker: string;
  private readonly supervisor: Supervisor;
  private readonly owner: boolean;
  private closed = false;
  private constructor(supervisor: Supervisor, owner: boolean) {
    const { root } = supervisor;
    super(join(root, "installation.sqlite"), {
      readwrite: true,
      create: owner,
    });
    this.supervisor = supervisor;
    this.owner = owner;
    this.marker = join(root, "admitted");
    if (owner) writeFileSync(this.marker, "", { flag: "wx", mode: 0o600 });
  }
  static fresh(
    removeAdmission = (path: string) => rmSync(path, { force: true }),
  ) {
    return new InstallationJournal(
      {
        root: mkdtempSync(join(tmpdir(), "laranja-provision-")),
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
    const singleUse = basename(root) === transferred;
    const admission = { retired: singleUse };
    if (
      admission.retired &&
      permit &&
      /^attempt-[a-zA-Z0-9]{6}$/.test(permit)
    ) {
      try {
        rmdirSync(join(root, permit));
        admission.retired = false;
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
  transfer() {
    if (!this.owner || !this.admitted() || this.inTransaction)
      throw new Error("cannot transfer installation");
    this.supervisor.admission.retired = true;
    this.close();
    const directory = mkdtempSync(join(tmpdir(), "laranja-operator-"));
    const root = join(directory, transferred);
    try {
      renameSync(this.supervisor.root, root);
    } catch (error) {
      rmSync(directory, { recursive: true, force: true });
      throw error;
    }
    const removeAdmission = (path: string) => rmSync(path, { force: true });
    const admission = { retired: false };
    let active: InstallationJournal | undefined;
    let launched = false;
    const withdraw = () => {
      admission.retired = true;
      removeAdmission(join(root, "admitted"));
    };
    return {
      launch<A>(run: (root: string, permit: string) => A) {
        if (active || launched || admission.retired)
          throw new Error("cannot launch child");
        launched = true;
        try {
          if (!existsSync(join(root, "admitted")))
            throw new Error("missing admission");
          const permit = mkdtempSync(join(root, "attempt-"));
          try {
            return run(root, basename(permit));
          } finally {
            if (existsSync(permit)) rmdirSync(permit);
          }
        } catch (error) {
          withdraw();
          throw error;
        }
      },
      // Only a live connection issued here can use this operator's evidence.
      owns(connection: InstallationJournal) {
        return !admission.retired && active === connection;
      },
      attach() {
        if (active) throw new Error("operator journal in use");
        const supervisor: Supervisor = {
          root,
          admission,
          removeAdmission,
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
        rmSync(directory, { recursive: true, force: true });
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
  admitted() {
    if (
      this.supervisor.admission.retired ||
      (this.requiresComparison && this.closed)
    )
      return false;
    if (existsSync(this.marker)) return true;
    // A missing marker on the live attachment is a withdrawal, even for
    // an ordinary read. Restoring the file cannot reverse that observation.
    if (this.requiresComparison) this.supervisor.admission.retired = true;
    return false;
  }
  retire() {
    // Never let an expired attachment retire a live successor.
    if (this.requiresComparison && this.closed) return;
    // All connections share the refusal even if file removal throws.
    this.supervisor.admission.retired = true;
    try {
      this.supervisor.removeAdmission(this.marker);
    } finally {
      this.close();
    }
  }
  override close(throwOnError?: boolean) {
    super.close(throwOnError);
    this.closed = true;
    this.supervisor.release?.();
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
