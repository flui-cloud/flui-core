import { updateOperationOf } from './platform-update.outcome';

it('names the operation the answer is about', () => {
  const id = '9f68e8cd-1259-44eb-bcaa-74beeef24ba1';
  expect(updateOperationOf({ id, status: 'IN_PROGRESS' })).toBe(id);
  expect(updateOperationOf({ id: 'x' })).toBeUndefined();
  expect(updateOperationOf(null)).toBeUndefined();
});
