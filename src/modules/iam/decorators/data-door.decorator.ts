import { applyDecorators, SetMetadata } from '@nestjs/common';

export const DATA_DOOR_KEY = 'iam:dataDoor';
export const DATA_DOOR_CHECKED_ON_KEY = 'iam:dataDoorCheckedOn';

/**
 * Where `data:access` is decided for a door.
 *
 * - `installation` (the default): by the permission guard, on the cluster named
 *   by a `:clusterId` parameter, otherwise only by a grant that holds
 *   everywhere. A grant scoped to one application or project opens nothing here.
 * - `application`: per application, by the guard or the handler that resolves
 *   it (`AppAccessGuard`, `AppOwnershipGuard`, the build access check). The
 *   permission guard only asks whether the caller holds it anywhere.
 */
export type DataDoorCheckedOn = 'installation' | 'application';

/**
 * This route reaches the data of an application — a log, a value, a console, a
 * shell, a restore. It then also needs `data:access`, on top of whatever else
 * it asks for, and every call is recorded as a read of data.
 */
export const DataDoor = (checkedOn: DataDoorCheckedOn = 'installation') =>
  applyDecorators(
    SetMetadata(DATA_DOOR_KEY, true),
    SetMetadata(DATA_DOOR_CHECKED_ON_KEY, checkedOn),
  );
