import { CrashDiagnosisDto } from '../dto/crash-diagnosis.dto';
import { CrashDiagnosisEntity } from '../entities/crash-diagnosis.entity';

/**
 * What a diagnosis shows its reader, over HTTP and over the socket alike. The
 * pod snapshot it was made from stays in the row: it is the whole pod object,
 * node, addresses and literal environment included.
 */
export function toCrashDiagnosisDto(
  entity: CrashDiagnosisEntity,
): CrashDiagnosisDto {
  return {
    id: entity.id,
    applicationId: entity.applicationId,
    podName: entity.podName,
    containerName: entity.containerName,
    category: entity.category,
    severity: entity.severity,
    title: entity.title,
    explanation: entity.explanation,
    evidence: entity.evidence,
    patternMatchedKey: entity.patternMatchedKey,
    suggestedAction: entity.suggestedAction,
    resolvedAt: entity.resolvedAt,
    createdAt: entity.createdAt,
  };
}
