import { CurrentUser } from '../types/common.type';

/**
 * Whether the user holds every required permission, either directly, through
 * the module's `manage` permission, or through the `*:*` wildcard.
 */
export const hasPermissions = (
  currentUser: Pick<CurrentUser, 'permissionNames'> | null | undefined,
  requiredPermissions: string[]
): boolean => {
  const userPermissions = currentUser?.permissionNames || [];

  // All permissions wildcard
  if (userPermissions.includes('*:*')) return true;

  return requiredPermissions.every(p => {
    if (userPermissions.includes(p)) return true;

    const [module] = p.split(':');
    return userPermissions.includes(`${module}:manage`);
  });
};

const createPermissions = (moduleName: string) => {
  const read = `${moduleName}:read`;
  const create = `${moduleName}:create`;
  const update = `${moduleName}:update`;
  const del = `${moduleName}:delete`;

  return {
    READ: [read],
    CREATE: [create],
    UPDATE: [update],
    DELETE: [del],
    READ_CREATE: [read, create],
    READ_UPDATE: [read, update],
    READ_DELETE: [read, del],
    READ_CREATE_UPDATE: [read, create, update],
    READ_CREATE_DELETE: [read, create, del],
    READ_UPDATE_DELETE: [read, update, del],
    READ_CREATE_UPDATE_DELETE: [read, create, update, del],
    CREATE_UPDATE_DELETE: [create, update, del],
    CREATE_UPDATE: [create, update],
    CREATE_DELETE: [create, del],
    UPDATE_DELETE: [update, del],
  };
};

export const schedulesPermissions = createPermissions('schedules');
export const pollsPermissions = createPermissions('polls');
export const productsPermissions = createPermissions('products');
export const articlesPermissions = createPermissions('articles');
export const statsPermissions = createPermissions('stats');
export const workoutsPermissions = createPermissions('workouts');
export const chatsPermissions = createPermissions('chats');
export const userWeightsPermissions = createPermissions('user_weights');

export const usersPermissions = createPermissions('users');
export const companiesPermissions = createPermissions('companies');

export const plansPermissions = createPermissions('plans');

export const promotionsPermissions = createPermissions('promotions');

export const subcriptionsPermissions = createPermissions('subcriptions');
