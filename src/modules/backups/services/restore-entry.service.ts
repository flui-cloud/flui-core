import { Injectable } from '@nestjs/common';
import type { ApplicationEntity } from '../../applications/entities/application.entity';
import type { CatalogAppDefinitionEntity } from '../../catalog/entities/catalog-app-definition.entity';
import { CatalogAppDefinitionRepository } from '../../catalog/repositories/catalog-app-definition.repository';
import type { RestoredInstall } from '../../catalog/utils/restored-manifest.util';
import type { BackupArtifactEntity } from '../entities/backup-artifact.entity';
import {
  imageServerVersion,
  laterServerNote,
  olderServerNote,
  restoreVersionProblem,
  serverMajor,
  uncheckedVersionNote,
} from '../utils/engine-version.util';
import {
  BackupSource,
  EntryPart,
  databaseIn,
  entryOfImage,
  imageOf,
  isBehindFerretDb,
  namedByInstall,
  sameImageTag,
  sourceOf,
  volumeFor,
} from '../utils/restore-entry.util';
import type { ContinuousBackupEngine } from './continuous-backup-engine.interface';

const NOTHING_CREATED = 'Nothing was created.';

export interface RestoreEntry {
  slug: string;
  definition: CatalogAppDefinitionEntity | null;
  /** What of the entry is installed; the restore it is for is added to it. */
  takes: Omit<RestoredInstall, 'job'>;
  /** It signs in with the names of the source, so what belonged to whom can stay so. */
  sameNames: boolean;
  /** Which of its names the entry gives after the install, so those of the source have to be passed. */
  namedByInstall: string[];
  /** What to say about a restore that is tried all the same. */
  warning: string | null;
  /** For the log, when the versions could not be compared. */
  unchecked: string | null;
}

interface Found {
  slug: string;
  component?: string;
  definition: CatalogAppDefinitionEntity | null;
  part: EntryPart | null;
}

type Artifact = Pick<
  BackupArtifactEntity,
  'engine' | 'engineVersion' | 'manifestSummary'
>;

/**
 * The entry of the catalog a backup goes back into: the one its database came
 * from, down to the component of a composed application. A version that cannot
 * take it is refused here, before anything is installed.
 */
@Injectable()
export class RestoreEntryService {
  constructor(private readonly definitions: CatalogAppDefinitionRepository) {}

  async entryFor(
    artifact: Artifact,
    sourceApp: ApplicationEntity | null,
    engine: Pick<
      ContinuousBackupEngine,
      'engine' | 'catalogSlug' | 'loadIntoRestored' | 'restoreEnvPrefix'
    >,
    userId?: string,
  ): Promise<RestoreEntry> {
    const summary = artifact.manifestSummary;
    const source = sourceOf(summary, sourceApp);
    if (isBehindFerretDb(source.image)) {
      throw new Error(
        `Flui cannot restore the PostgreSQL behind FerretDB from a dump yet. Restore its volume instead. ${NOTHING_CREATED}`,
      );
    }
    const found = await this.find(source, engine, userId);
    const { part } = found;
    const loadedAsDump = !!engine.loadIntoRestored;
    const versionsOn = (image?: string) => ({
      engine: engine.engine,
      backup: artifact.engineVersion,
      server: imageServerVersion(image),
      loadedAsDump,
    });
    const ownTag = part ? sameImageTag(part, source.image) : undefined;
    const moved = part && this.hasMoved(artifact, imageOf(part), source.image);
    const imageTag = moved && ownTag ? ownTag : undefined;
    const image = part && imageOf(imageTag ? withTag(part, imageTag) : part);
    const versions = versionsOn(image ?? undefined);
    const problem = restoreVersionProblem(versions);
    if (problem) throw new Error(`${problem} ${NOTHING_CREATED}`);
    const volumeSize = part ? volumeFor(part, source, summary) : undefined;
    const given = namedByInstall(part);
    const knowsNames = !!summary?.identities;
    return {
      slug: found.slug,
      definition: found.definition,
      takes: {
        ...(found.component ? { component: found.component } : {}),
        ...(imageTag ? { imageTag } : {}),
        ...(volumeSize ? { volumeSize } : {}),
      },
      sameNames:
        knowsNames || (!!found.component && (!given.length || !!sourceApp)),
      namedByInstall: given,
      warning: olderServerNote(versions) ?? laterServerNote(versions),
      unchecked: uncheckedVersionNote(versions),
    };
  }

  /** The entry went on to another major version than the one the backup was taken from. */
  private hasMoved(
    { engineVersion }: Artifact,
    entry: string,
    source?: string,
  ): boolean {
    const from = serverMajor(engineVersion ?? imageServerVersion(source));
    const into = serverMajor(imageServerVersion(entry));
    return from !== null && into !== null && from !== into;
  }

  private async find(
    source: BackupSource,
    engine: Pick<
      ContinuousBackupEngine,
      'engine' | 'catalogSlug' | 'loadIntoRestored' | 'restoreEnvPrefix'
    >,
    userId?: string,
  ): Promise<Found> {
    const slug = source.catalogApp ?? entryOfImage(source.image);
    if (slug) {
      const component = source.catalogApp ? source.component : undefined;
      const own = await this.partOf(slug, component, userId);
      if (own && this.boots(own.part, engine)) return own;
    }
    const usual = await this.partOf(engine.catalogSlug, undefined, userId);
    return usual ?? { slug: engine.catalogSlug, definition: null, part: null };
  }

  private async partOf(
    slug: string,
    component: string | undefined,
    userId?: string,
  ): Promise<(Found & { part: EntryPart }) | null> {
    const definition = await this.definitions.findPublishedBySlug(slug, userId);
    const part =
      definition?.manifest && databaseIn(definition.manifest, component);
    return part ? { slug, component, definition, part } : null;
  }

  /** PostgreSQL is brought back by its own image, which only some entries run. */
  private boots(
    part: EntryPart,
    engine: Pick<
      ContinuousBackupEngine,
      'engine' | 'loadIntoRestored' | 'restoreEnvPrefix'
    >,
  ): boolean {
    if (engine.loadIntoRestored || engine.engine === 'mariadb') return true;
    return part.env.some((e) => e.name === `${engine.restoreEnvPrefix}RESTORE`);
  }
}

const withTag = (part: EntryPart, tag: string): EntryPart => ({
  ...part,
  image: { ...part.image, tag },
});
