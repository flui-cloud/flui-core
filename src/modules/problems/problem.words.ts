import { CrashCategory } from '../scaling/enums/crash-category.enum';

/** Where in the dashboard the proof of a problem is, and what can be done about it. */
export const PROBLEM_PLACES = [
  'logs',
  'monitoring',
  'resources',
  'configuration',
  'versions',
  'address',
  'schedules',
  'messaging',
  'backups',
  'scaling',
  'server',
] as const;
export type ProblemPlace = (typeof PROBLEM_PLACES)[number];

interface Words {
  /** After the name: "web is waiting for a server with room". */
  says: string;
  means: string;
  place: ProblemPlace;
  /** What a person sees of another problem: once that one is known, this adds nothing. */
  symptom?: boolean;
}

export const CAUSES = {
  no_room: {
    says: 'is waiting for a server with room',
    means:
      'No server has the CPU and memory this app reserves. It starts by itself as soon as one does.',
    place: 'scaling',
  },
  out_of_memory: {
    says: 'runs out of memory',
    means: 'It used more memory than its limit and was stopped.',
    place: 'resources',
  },
  configuration: {
    says: 'cannot start with its configuration',
    means: 'Something it needs to start is missing or wrong.',
    place: 'configuration',
  },
  image: {
    says: 'cannot download its image',
    means:
      'The image does not exist, or the registry did not let Flui download it.',
    place: 'versions',
  },
  unreachable: {
    says: 'cannot be reached from outside',
    means: 'It runs, but it has no address yet.',
    place: 'address',
  },
  errors: {
    says: 'answers with errors',
    means: 'Many of its requests end with a server error.',
    place: 'logs',
  },
  keeps_stopping: {
    says: 'keeps stopping',
    means:
      'It starts, stops and starts again. The last lines of its logs usually say why.',
    place: 'logs',
  },
  not_answering: {
    says: 'does not answer its health check',
    means: 'It started, but it does not answer where Flui expects it to.',
    place: 'logs',
  },
  volume_full: {
    says: 'is running out of disk space',
    means: 'When its volume is full it can no longer write.',
    place: 'resources',
  },
  slow: {
    says: 'is slower than usual',
    means: 'Its answers take much longer than they did in the last hours.',
    place: 'monitoring',
  },
  memory_high: {
    says: 'is close to its memory limit',
    means: 'If it reaches the limit it is stopped and started again.',
    place: 'resources',
  },
  schedule: {
    says: 'has a schedule that keeps failing',
    means: 'The last runs of a schedule failed.',
    place: 'schedules',
  },
  queue: {
    says: 'has a queue that keeps growing',
    means: 'Messages arrive faster than they are handled.',
    place: 'messaging',
  },
  backup: {
    says: 'was not backed up',
    means: 'Its last backup failed or did not start.',
    place: 'backups',
  },
  down: {
    says: 'is down',
    means: 'None of its copies is running.',
    place: 'logs',
    symptom: true,
  },
  not_ready: {
    says: 'has copies that are not ready',
    means: 'It runs with fewer copies than it should.',
    place: 'logs',
    symptom: true,
  },
  server_down: {
    says: 'does not answer',
    means: 'Flui has no news from this server.',
    place: 'server',
  },
  server_disk: {
    says: 'is running out of disk space',
    means: 'When the disk is full the apps on this server can stop.',
    place: 'server',
  },
  server_memory: {
    says: 'is almost out of memory',
    means: 'Less than a tenth of its memory is free.',
    place: 'server',
  },
  server_cpu: {
    says: 'is overloaded',
    means: 'Its CPU has been almost fully used for a while.',
    place: 'server',
  },
  server_images: {
    says: 'cannot download images',
    means: 'New apps and new versions cannot start on this server.',
    place: 'server',
  },
  server_names: {
    says: 'cannot look up some names',
    means:
      'A name server it asks no longer answers. Choose others for the cluster if it stays so.',
    place: 'server',
  },
  server_link: {
    says: 'is using most of its connection',
    means: 'Pages and downloads through it get slower.',
    place: 'server',
  },
  server_upkeep: {
    says: 'needs maintenance',
    means: 'Its updates are off, or it has to restart to finish one.',
    place: 'server',
  },
  server_access: {
    says: 'had an unusual sign-in',
    means: 'Somebody signed in to this server in an unusual way.',
    place: 'server',
  },
  server_attempts: {
    says: 'gets many failed sign-ins',
    means:
      'Somebody keeps trying to sign in, and fails. Every server open to the internet gets some of these.',
    place: 'server',
  },
  other: { says: 'needs a look', means: '', place: 'monitoring' },
} as const satisfies Record<string, Words>;

export type ProblemCause = keyof typeof CAUSES;
export const PROBLEM_CAUSES = Object.keys(CAUSES) as ProblemCause[];

export const wordsOf = (cause: ProblemCause): Words => CAUSES[cause];

export const CAUSE_OF_CATEGORY: Record<CrashCategory, ProblemCause> = {
  [CrashCategory.UNSCHEDULABLE]: 'no_room',
  [CrashCategory.OOM_KILLED]: 'out_of_memory',
  [CrashCategory.CONFIG_ERROR]: 'configuration',
  [CrashCategory.IMAGE_PULL_ERROR]: 'image',
  [CrashCategory.PROBE_FAILURE]: 'not_answering',
  [CrashCategory.CRASH_LOOP]: 'keeps_stopping',
  [CrashCategory.UNKNOWN]: 'other',
};

export const CAUSE_OF_ALERT: Record<string, ProblemCause> = {
  FluiAppDown: 'down',
  FluiAppNotFullyReady: 'not_ready',
  FluiAppCrashLooping: 'keeps_stopping',
  FluiAppMemoryNearLimit: 'memory_high',
  FluiAppHighErrorRate: 'errors',
  FluiAppErrorsSudden: 'errors',
  FluiAppHighLatency: 'slow',
  FluiAppSlower: 'slow',
  FluiVolumeNearFull: 'volume_full',
  FluiVolumeCriticallyFull: 'volume_full',
  FluiScheduleFailing: 'schedule',
  FluiQueueGrowing: 'queue',
  FluiBackupFailed: 'backup',
  FluiBackupMissed: 'backup',
  FluiNodeDown: 'server_down',
  FluiNodeDiskNearFull: 'server_disk',
  FluiNodeDiskFillingFast: 'server_disk',
  FluiNodeMemoryPressure: 'server_memory',
  FluiNodeCpuSaturated: 'server_cpu',
  FluiNodeImagePullsFailing: 'server_images',
  FluiNodeNameServerSilent: 'server_names',
  FluiNodeNamesNotFound: 'server_names',
  FluiNodeBandwidthHigh: 'server_link',
  FluiNodeMonthlyTrafficHigh: 'server_link',
  FluiNodeRebootPending: 'server_upkeep',
  FluiNodeSecurityUpdatesOff: 'server_upkeep',
  FluiNodeLoginWithoutCertificate: 'server_access',
  FluiNodeLoginFromNewAddress: 'server_access',
  FluiNodeLoginAttempts: 'server_attempts',
};

/** Where to go for an alert that has no cause of its own. */
export const PLACE_OF_ALERT: Record<string, ProblemPlace> = {
  FluiScalingNeedsPerson: 'scaling',
  FluiPlatformNotRecoverable: 'backups',
  FluiCertificateExpiringSoon: 'address',
  FluiCertificateExpiring: 'address',
  FluiCertificateNotReady: 'address',
  FluiReplicatedVolumeCopyUnreachable: 'resources',
  FluiReplicatedVolumeBehind: 'resources',
  FluiReplicatedVolumeWritesHeld: 'resources',
};

/** News and tests: nothing is wrong. */
export const NO_PROBLEM = new Set([
  'FluiAppTrafficPeak',
  'FluiTrafficSurge',
  'FluiTestAlert',
]);
