import { byCodeUnit } from '../../../common/utils/by-code-unit.util';
import { ApplicationEntity } from '../entities/application.entity';
import { GitBuildSourceConfig } from '../interfaces/source-config.interface';

export function sameRepositoryId(
  a: ApplicationEntity,
  b: ApplicationEntity,
): boolean {
  const idOf = ({ sourceConfig }: ApplicationEntity) =>
    (sourceConfig as GitBuildSourceConfig | undefined)?.repositoryId;
  return !!idOf(a) && idOf(a) === idOf(b);
}

export function differentVariables(
  source: ApplicationEntity,
  target: ApplicationEntity,
): { variablesOnlyOnSource: string[]; variablesOnlyHere: string[] } {
  const names = (app: ApplicationEntity) => (app.env ?? []).map((e) => e.name);
  const without = (a: string[], b: string[]) =>
    [...new Set(a.filter((name) => !b.includes(name)))].sort(byCodeUnit);
  const [there, here] = [names(source), names(target)];
  return {
    variablesOnlyOnSource: without(there, here),
    variablesOnlyHere: without(here, there),
  };
}
