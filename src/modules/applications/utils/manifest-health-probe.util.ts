import type { ApplicationManifest } from '../interfaces/application-manifest.interface';

/** The health check a flui.yaml asks for. */
export const healthProbeOf = ({ deploy }: ApplicationManifest) =>
  deploy.healthcheck
    ? {
        type: 'http' as const,
        httpPath: deploy.healthcheck.path,
        httpPort: deploy.healthcheck.port ?? deploy.port,
        httpScheme: 'HTTP' as const,
      }
    : { type: 'none' as const };
