import { Database } from "bun:sqlite";
import {
  existsSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Supervisor = {
  readonly root: string;
  readonly removeAdmission: (path: string) => void;
  retired: boolean;
  readonly release?: () => void;
};

// A private temporary directory models the separately trusted supervisor.
// Only a fresh installation receives admission. Reopen never issues it.
export class InstallationJournal extends Database {
  private readonly admission: string;
  private readonly supervisor: Supervisor;
  private readonly owner: boolean;
  private constructor(supervisor: Supervisor, owner: boolean) {
    const { root } = supervisor;
    super(join(root, "installation.sqlite"), {
      readwrite: true,
      create: owner,
    });
    this.supervisor = supervisor;
    this.owner = owner;
    this.admission = join(root, "admitted");
    if (owner) writeFileSync(this.admission, "", { flag: "wx", mode: 0o600 });
  }
  static fresh(
    removeAdmission = (path: string) => rmSync(path, { force: true }),
  ) {
    return new InstallationJournal(
      {
        root: mkdtempSync(join(tmpdir(), "laranja-provision-")),
        retired: false,
        removeAdmission,
      },
      true,
    );
  }
  // The launcher test owns one private working directory and runs children
  // serially. Only its parent creates the database and grants admission.
  static forLauncher() {
    return new InstallationJournal(
      {
        root: process.cwd(),
        retired: false,
        removeAdmission: (path) => rmSync(path, { force: true }),
      },
      false,
    );
  }
  // Move the closed journal and its existing admission together. The
  // operator owns the only mutable copy. Each attach constructs a fresh
  // supervisor with no connection to the previous in-memory retirement bit.
  transfer() {
    if (!this.owner || !this.admitted() || this.inTransaction)
      throw new Error("cannot transfer installation");
    this.supervisor.retired = true;
    this.close();
    const directory = mkdtempSync(join(tmpdir(), "laranja-operator-"));
    const root = join(directory, "retained");
    try {
      renameSync(this.supervisor.root, root);
    } catch (error) {
      rmSync(directory, { recursive: true, force: true });
      throw error;
    }
    const removeAdmission = (path: string) => rmSync(path, { force: true });
    let active: Supervisor | undefined;
    return {
      attach() {
        if (active) throw new Error("operator journal in use");
        const supervisor: Supervisor = {
          root,
          retired: false,
          removeAdmission,
          release() {
            if (active === supervisor) active = undefined;
          },
        };
        try {
          const connection = new InstallationJournal(supervisor, false);
          active = supervisor;
          return connection;
        } catch (error) {
          // A surviving admission file cannot resolve loss of the journal.
          removeAdmission(join(root, "admitted"));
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
  admitted() {
    return !this.supervisor.retired && existsSync(this.admission);
  }
  retire() {
    // All connections share the refusal even if file removal throws.
    this.supervisor.retired = true;
    try {
      this.supervisor.removeAdmission(this.admission);
    } finally {
      this.close();
    }
  }
  override close(throwOnError?: boolean) {
    super.close(throwOnError);
    this.supervisor.release?.();
  }
  reopen() {
    if (this.supervisor.release)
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
