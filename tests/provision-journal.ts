import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Supervisor = {
  readonly root: string;
  readonly removeAdmission: (path: string) => void;
  retired: boolean;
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
  reopen() {
    this.close();
    return new InstallationJournal(this.supervisor, false);
  }
  override [Symbol.dispose]() {
    this.close();
    if (this.owner)
      rmSync(this.supervisor.root, { recursive: true, force: true });
  }
}
