import { ForbiddenError } from '../../utils/errors.util';
import { hasPermissions } from '../../utils/permissions';

/**
 * Require authentication decorator
 */
export const withPermissions = (
  requiredPermissions: string[],
  resolver: Function
) => {
  return async (parent: any, args: any, context: any, info: any) => {
    if (!hasPermissions(context.currentUser, requiredPermissions)) {
      throw new ForbiddenError();
    }

    return resolver(parent, args, context, info);
  };
};
