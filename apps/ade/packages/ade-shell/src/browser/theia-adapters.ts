/**
 * Theia protected/internal API adapters.
 *
 * Theia 1.77.1 exposes these APIs through deep `@theia/<package>/lib/...` imports, not
 * a stable semver façade. They are isolated here so an upgrade has one file to
 * re-check. The rest of the shell depends on the small methods below.
 */
import { inject, injectable } from "inversify";
import URI from "@theia/core/lib/common/uri";
import { InMemoryResources } from "@theia/core/lib/common/resource";
import { OpenerService, open } from "@theia/core/lib/browser/opener-service";
import { DiffUris } from "@theia/core/lib/browser/diff-uris";
import {
  FileDialogService,
} from "@theia/filesystem/lib/browser/file-dialog/file-dialog-service";
import type { OpenFileDialogProps } from "@theia/filesystem/lib/browser/file-dialog/file-dialog";
import { TerminalService } from "@theia/terminal/lib/browser/base/terminal-service";
import type { ReviewDocument } from "../common/rpc";

@injectable()
export class TheiaProjectDialogAdapter {
  constructor(@inject(FileDialogService) protected readonly dialogs: FileDialogService) {}

  async chooseProjectFolder(): Promise<string | null> {
    const props: OpenFileDialogProps = {
      title: "Open a Violette ADE project folder",
      openLabel: "Open Project",
      canSelectFiles: false,
      canSelectFolders: true,
      canSelectMany: false,
    };
    const selected = await this.dialogs.showOpenDialog(props);
    if (selected === undefined || Array.isArray(selected)) return null;
    return selected.path.fsPath();
  }
}

@injectable()
export class TheiaEditorAdapter {
  protected sequence = 0;

  constructor(
    @inject(OpenerService) protected readonly opener: OpenerService,
    @inject(InMemoryResources) protected readonly memory: InMemoryResources,
  ) {}

  async openFile(absolutePath: string): Promise<void> {
    await open(this.opener, URI.fromFilePath(absolutePath));
  }

  /**
   * Open a side-by-side diff from ReviewService data. Both sides are in-memory
   * resources, so no review copy is written into the project or user data.
   */
  async openReviewDiff(document: ReviewDocument): Promise<boolean> {
    if (document.before.text === null || document.after.text === null) {
      return false;
    }
    const suffix = `review-${document.toolCallId}-${this.sequence++}`;
    const extension = extensionOf(document.targetPath);
    const beforeUri = URI.fromComponents({
      scheme: "violette-review",
      authority: "",
      path: `/${suffix}/before.${extension}`,
      query: "",
      fragment: "",
    });
    const afterUri = URI.fromComponents({
      scheme: "violette-review",
      authority: "",
      path: `/${suffix}/after.${extension}`,
      query: "",
      fragment: "",
    });
    this.memory.add(beforeUri, document.before.text);
    this.memory.add(afterUri, document.after.text);
    const diff = DiffUris.encode(
      beforeUri,
      afterUri,
      `${document.targetPath} (review: ${document.source})`,
    );
    await open(this.opener, diff);
    return true;
  }
}

@injectable()
export class TheiaTerminalAdapter {
  constructor(@inject(TerminalService) protected readonly terminals: TerminalService) {}

  /**
   * Theia's user terminal. It is intentionally not connected to the agent tool
   * surface: the product exposes read/write/edit only.
   */
  async openTerminal(): Promise<void> {
    const terminal = await this.terminals.newTerminal({
      title: "Violette ADE Terminal",
      destroyTermOnClose: true,
    });
    await terminal.start();
    await this.terminals.open(terminal);
  }

  /**
   * Open the existing Theia terminal with its working directory set to a task
   * worktree (MULTITASK_DECISIONS §1: the escape hatch is the Theia terminal).
   * This is a UI-only operation; the terminal is never exposed to agent tools
   * or automation control.
   */
  async openTerminalAt(cwd: string, title = "Violette ADE Task Terminal"): Promise<void> {
    const terminal = await this.terminals.newTerminal({
      title,
      cwd: URI.fromFilePath(cwd),
      destroyTermOnClose: true,
    });
    await terminal.start();
    await this.terminals.open(terminal);
  }

  /**
   * E2E-only: run one command in a dedicated user terminal and read its output.
   *
   * The shell is pinned (`cmd.exe` on Windows, `/bin/bash` elsewhere) so the
   * exit-status syntax is unambiguous. This is still the ordinary user
   * terminal service — no agent tool gained a shell. The captured text is a
   * test projection, not a runtime event.
   */
  async runAndCapture(command: string): Promise<{ output: string; exitCode: number }> {
    const windows = isWindows();
    const terminal = await this.terminals.newTerminal({
      title: "Violette ADE E2E Terminal",
      shellPath: windows ? "cmd.exe" : "/bin/bash",
      destroyTermOnClose: true,
    });
    await terminal.start();
    await this.terminals.open(terminal);

    const marker = `__VIOLETTE_EXIT_${Date.now().toString(36)}_`;
    const wrapped = windows
      ? `${command} & echo ${marker}%ERRORLEVEL%`
      : `${command}; echo ${marker}$?`;
    let captured = "";
    const subscription = terminal.onOutput(text => {
      captured += text;
    });
    terminal.sendText(`${wrapped}\r`);

    const deadline = Date.now() + 30_000;
    let exitCode = -1;
    const pattern = new RegExp(`${marker}\\s*(-?\\d+)`);
    while (Date.now() < deadline) {
      const match = captured.match(pattern);
      if (match !== null) {
        exitCode = Number(match[1]);
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    try {
      subscription.dispose();
    } catch {
      // The terminal may already be gone.
    }

    const text = stripAnsi(captured);
    const markerIndex = text.indexOf(marker);
    let output = markerIndex >= 0 ? text.slice(0, markerIndex) : text;
    // Remove the echoed command line and the prompt glyphs around it.
    output = output.split(wrapped).join("");
    output = output.replace(/\r/g, "");
    return { output: output.trim(), exitCode };
  }
}

function isWindows(): boolean {
  return typeof navigator !== "undefined" && /Windows/i.test(navigator.userAgent);
}

function stripAnsi(text: string): string {
  return text
    .replace(/\u001b\][^\u0007]*\u0007/g, "")
    .replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "")
    .replace(/\u001b[()][A-Za-z0-9]/g, "");
}

function extensionOf(targetPath: string): string {
  const name = targetPath.split("/").pop() ?? "file.txt";
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return "txt";
  const extension = name.slice(dot + 1).replace(/[^A-Za-z0-9]+/g, "");
  return extension.length === 0 ? "txt" : extension.slice(0, 12);
}
