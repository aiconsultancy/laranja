import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A private temporary directory models the separately trusted supervisor.
// Only a fresh installation receives admission. Reopen never issues it.
export class InstallationJournal extends Database {
  private readonly admission: string;
  private readonly root: string;
  private readonly owner: boolean;
  private constructor(root: string, owner: boolean) {
    super(join(root, "installation.sqlite"), {
      readwrite: true,
      create: owner,
    });
    this.root = root;
    this.owner = owner;
    this.admission = join(root, "admitted");
    if (owner) writeFileSync(this.admission, "", { flag: "wx", mode: 0o600 });
  }
  static fresh() {
    return new InstallationJournal(
      mkdtempSync(join(tmpdir(), "laranja-provision-")),
      true,
    );
  }
  admitted() {
    return existsSync(this.admission);
  }
  retire() {
    rmSync(this.admission, { force: true });
    this.close();
  }
  reopen() {
    this.close();
    return new InstallationJournal(this.root, false);
  }
  override [Symbol.dispose]() {
    this.close();
    if (this.owner) rmSync(this.root, { recursive: true, force: true });
  }
}
