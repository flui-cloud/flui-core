import chalk from 'chalk';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import ora, { Ora } from 'ora';
import { InstallProgress, formatStep } from './install-progress';

const LAST_LINE_WIDTH = 70;

/**
 * The installation as named steps on screen, with the raw log kept in a file.
 * An installer that predates the step markers still shows its latest line, so
 * the screen is never silent.
 */
export class InstallProgressView {
  readonly logPath: string;
  private readonly file: fs.WriteStream;
  private readonly progress: InstallProgress;
  private spinner: Ora | null = null;
  private sawStep = false;
  private stopped = false;
  /** The installer wrote its last line. */
  finished = false;

  constructor(
    clusterId: string,
    private readonly verbose: boolean,
  ) {
    const dir = path.join(os.homedir(), '.flui', 'logs');
    fs.mkdirSync(dir, { recursive: true });
    this.logPath = path.join(dir, `install-${clusterId}.log`);
    this.file = fs.createWriteStream(this.logPath, { flags: 'a' });
    this.progress = new InstallProgress(
      (step) => this.onStep(formatStep(step)),
      (line) => this.onLine(line),
      () => this.onDone(),
    );
    if (!verbose) this.spinner = ora('Installing…').start();
  }

  push(chunk: string): void {
    this.progress.push(chunk);
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.progress.flush();
    if (this.sawStep) this.spinner?.succeed();
    else this.spinner?.stop();
    this.spinner = null;
    this.file.end();
  }

  private onStep(label: string): void {
    const first = !this.sawStep;
    this.sawStep = true;
    if (this.verbose) {
      console.log(chalk.bold.cyan(`\n${label}\n`));
      return;
    }
    if (first) this.spinner?.stop();
    else this.spinner?.succeed();
    this.spinner = ora(label).start();
  }

  private onDone(): void {
    this.finished = true;
    if (!this.verbose) {
      this.spinner?.succeed();
      this.spinner = null;
    }
  }

  private onLine(line: string): void {
    this.file.write(`${line}\n`);
    if (this.verbose) {
      console.log(line);
      return;
    }
    if (!this.sawStep && this.spinner && line.trim()) {
      this.spinner.text = `Installing… ${chalk.dim(line.trim().slice(0, LAST_LINE_WIDTH))}`;
    }
  }
}
