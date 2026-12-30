import { Repository } from 'typeorm';
import { AppBuildEntity } from '../../app-builds/entities/app-build.entity';
import { InfrastructureOperationEntity } from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import { WorkflowRunStatus } from '../../repositories/services/github-workflow.service';
import { ApplicationEntity } from '../entities/application.entity';
import { statusOf } from './github-build-rows';
import { digestIn, sameTag } from './image-digest.util';
import { wasEverRolledOut } from './rolled-out';

/** How long a run that ended is asked about again when its content could not be read. */
const FRESH_MS = 30 * 60 * 1000;

export interface FinishedBuild {
  imageRef: string;
  /** This is the build somebody asked Flui for. */
  requested: boolean;
  /** Its workflow has just said it finished, perhaps not for the first time. */
  reported: boolean;
  /** The content it was built with, when that is known. */
  imageDigest?: string | null;
}

/** Whether somebody ran a build again after it had finished, which gives its tag a new content. */
export function ranAgain(
  run: WorkflowRunStatus,
  recorded: AppBuildEntity,
): boolean {
  return (
    !!run.runStartedAt &&
    !!recorded.completedAt &&
    run.runStartedAt > recorded.completedAt
  );
}

/** Whether this image is what the application was last released with. */
export function isRunning(
  app: ApplicationEntity | null,
  imageRef: string,
): boolean {
  const digest = digestIn(imageRef);
  return (
    sameTag(app?.imageRef, imageRef) &&
    (!digest || digestIn(app.imageRef) === digest)
  );
}

/** What the tags of finished builds mean, which building the same commit again changes. */
export class BuiltContent {
  constructor(
    private readonly operations: Repository<InfrastructureOperationEntity>,
    private readonly digestOfTag: (
      app: ApplicationEntity,
      imageRef: string,
    ) => Promise<string | null>,
  ) {}

  /**
   * What the tag of a build means now. The registry is asked only about a tag
   * that was released before, and only when there is a reason to think it moved:
   * its workflow has just run, or said it built something else. When it does
   * not answer, what the workflow said stands.
   */
  async of(
    app: ApplicationEntity,
    build: FinishedBuild,
  ): Promise<{ imageDigest: string | null; again?: boolean }> {
    const said = build.imageDigest ?? null;
    const released = (imageDigest: string | null) =>
      wasEverRolledOut(this.operations, app.id, {
        ...build,
        reported: build.reported || build.requested,
        imageDigest,
      });
    if (!(await released(null))) return { imageDigest: said };
    const mayHaveMoved = said
      ? !(await released(said))
      : build.reported || build.requested;
    if (!mayHaveMoved) return { imageDigest: said };
    const imageDigest = (await this.digestOfTag(app, build.imageRef)) ?? said;
    if (!imageDigest) return { imageDigest: null };
    return { imageDigest, again: !(await released(imageDigest)) };
  }

  /**
   * The newest run of the branch, met by the periodic check: null when nothing
   * about it is new. The registry is asked when the run is met for the first
   * time or ran again, as nobody may have reported it.
   */
  async toLookAt(
    app: ApplicationEntity,
    run: WorkflowRunStatus,
    recorded: AppBuildEntity | null,
    build: Omit<FinishedBuild, 'imageRef'> & { imageRef: string | null },
    live: boolean,
  ): Promise<{ imageDigest: string | null } | null> {
    const known = recorded?.imageDigest ?? null;
    if (!build.imageRef) return { imageDigest: known };
    const settled = recorded?.status === statusOf(run);
    const again = live && settled && ranAgain(run, recorded);
    if (again || (!settled && !known)) {
      const imageDigest = await this.digestOfTag(app, build.imageRef);
      if (!imageDigest && again) return null;
      return { imageDigest: imageDigest ?? known };
    }
    if (!live || !settled) return { imageDigest: known };
    const fresh = Date.now() - (run.updatedAt?.getTime() ?? 0) < FRESH_MS;
    const imageDigest =
      known ?? (fresh ? await this.digestOfTag(app, build.imageRef) : null);
    if (!imageDigest) return null;
    if (!known) return { imageDigest };
    if (!app.deployOnPush) return null;
    const found = { ...build, imageRef: build.imageRef, imageDigest };
    return (await this.of(app, found)).again ? { imageDigest } : null;
  }
}
