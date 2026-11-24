const managerRoles = new Set(['DIRECTOR', 'TEAM_LEAD']);

export const isAdmin = user => user?.role === 'ADMIN';
export const isHR = user => user?.role === 'HR';
export const isStaff = user => isAdmin(user) || isHR(user);
export const isManager = user => managerRoles.has(user?.role);
export const isEmployee = user => user?.role === 'EMPLOYEE';
export const ownsEmployee = (user, employeeId) => isEmployee(user) && Boolean(employeeId) && user.employee_id === employeeId;

function list(value) {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string') return [];
  try {
    const decoded = JSON.parse(value);
    return Array.isArray(decoded) ? decoded : [];
  } catch { return []; }
}

export function installAccess(api) {
  function scopeOrg(scope) {
    if (!scope) return null;
    if (scope.team_id) {
      return api.get(`SELECT b.id AS brand_id, d.id AS department_id, t.id AS team_id,
        b.name AS brand_name, d.name AS department_name, t.name AS team_name,
        b.code AS brand_code, d.code AS department_code, t.code AS team_code,
        COALESCE(b.archived_at, d.archived_at, t.archived_at) AS archived_at
        FROM teams t JOIN departments d ON d.id=t.department_id JOIN brands b ON b.id=d.brand_id WHERE t.id=?`, scope.team_id) ?? null;
    }
    if (scope.department_id) {
      return api.get(`SELECT b.id AS brand_id, d.id AS department_id, NULL AS team_id,
        b.name AS brand_name, d.name AS department_name, NULL AS team_name,
        b.code AS brand_code, d.code AS department_code, NULL AS team_code,
        COALESCE(b.archived_at, d.archived_at) AS archived_at
        FROM departments d JOIN brands b ON b.id=d.brand_id WHERE d.id=?`, scope.department_id) ?? null;
    }
    if (scope.brand_id) {
      return api.get(`SELECT id AS brand_id, NULL AS department_id, NULL AS team_id,
        name AS brand_name, NULL AS department_name, NULL AS team_name,
        code AS brand_code, NULL AS department_code, NULL AS team_code, archived_at
        FROM brands WHERE id=?`, scope.brand_id) ?? null;
    }
    return null;
  }

  function unitOrg(type, id) {
    const field = {brand:'brand_id', brands:'brand_id', department:'department_id', departments:'department_id', team:'team_id', teams:'team_id'}[type];
    return field ? scopeOrg({ [field]:id }) : null;
  }

  function employeeOrg(employeeId, date = api.today()) {
    if (!employeeId) return null;
    const assignment = api.get(`SELECT team_id FROM assignments WHERE employee_id=? AND effective_from<=?
      AND (effective_to IS NULL OR effective_to>?) ORDER BY effective_from DESC LIMIT 1`, employeeId, date, date);
    return scopeOrg(assignment);
  }

  function legacyEligible(user) {
    const today = api.today(), granted = user.scope_granted_on || today;
    if (!user.employee_id || granted > today) return false;
    const history = api.all(`SELECT a.team_id, t.department_id, a.effective_from, a.effective_to
      FROM assignments a JOIN teams t ON t.id=a.team_id WHERE a.employee_id=? AND a.effective_from<=?
      AND (a.effective_to IS NULL OR a.effective_to>?) ORDER BY a.effective_from`,user.employee_id,today,granted);
    const field = user.role === 'DIRECTOR' ? 'department_id' : 'team_id';
    let coveredThrough = granted;
    for (const assignment of history) {
      if (assignment.effective_from>coveredThrough || assignment[field]!==user[field]) return false;
      if (!assignment.effective_to || assignment.effective_to>today) return true;
      coveredThrough = assignment.effective_to;
    }
    return false;
  }

  function effectiveScopes(user, permission) {
    if (!isManager(user) || !['view','upload'].includes(permission)) return [];
    const source = user[`${permission}_scopes`];
    if (Array.isArray(source)) return source;
    const scopes = source == null && legacyEligible(user) ? [user] : list(source);
    return scopes.flatMap(scope => {
      const org = scopeOrg(scope);
      if (!org) return [];
      if (org.team_id) return [{team_id:org.team_id, brand_id:org.brand_id}];
      return org.department_id ? [{department_id:org.department_id, brand_id:org.brand_id}] : [];
    });
  }

  function canSignIn(user) {
    if (isStaff(user)) return true;
    if (isEmployee(user)) {
      const org = employeeOrg(user.employee_id);
      return Boolean(org && !org.archived_at);
    }
    if (!isManager(user)) return false;
    if (user.view_scopes == null && user.upload_scopes == null) return legacyEligible(user);
    return Boolean(employeeOrg(user.employee_id));
  }

  function assignedBrands(user) {
    if (isAdmin(user)) return null;
    if (isHR(user)) return list(user.brand_ids);
    return [...new Set([...effectiveScopes(user,'view'), ...effectiveScopes(user,'upload')].map(scope => scope.brand_id).filter(Boolean))];
  }

  function accountBrandIds(user) {
    if (isHR(user)) return assignedBrands(user);
    if (!isManager(user) && !isEmployee(user)) return [];
    return [...new Set([...assignedBrands(user), employeeOrg(user.employee_id)?.brand_id].filter(Boolean))];
  }

  function allows(user, org, permission) {
    if (isAdmin(user)) return true;
    if (!org?.brand_id) return false;
    if (isHR(user)) return assignedBrands(user).includes(org.brand_id);
    return effectiveScopes(user, permission).some(scope => (scope.brand_id == null || scope.brand_id === org.brand_id) &&
      (scope.team_id ? scope.team_id === org.team_id : scope.department_id && scope.department_id === org.department_id));
  }

  const canUpload = (user, org) => allows(user, org, 'upload');
  function hasPermission(user, permission) {
    return isAdmin(user) || (isHR(user) ? assignedBrands(user).length>0 : effectiveScopes(user,permission).length>0);
  }
  function canWriteFor(user, org, employeeId) {
    if (!canUpload(user, org)) return false;
    if (!isManager(user)) return isStaff(user);
    if (!employeeId) return false;
    const target = api.get('SELECT role FROM users WHERE employee_id=?', employeeId);
    return !isStaff(target) && !(user.role === 'TEAM_LEAD' && target?.role === 'DIRECTOR');
  }

  api.access = {
    isAdmin, isHR, isStaff, isManager, isEmployee, ownsEmployee, canAudit:user => isAdmin(user) || (isHR(user) && Boolean(user.audit_access)),
    assignedBrands, accountBrandIds, employeeOrg, unitOrg, scopeOrg, effectiveScopes, canSignIn,
    canView:(user, org) => allows(user, org, 'view'), canUpload, canWriteFor,
    hasView:user => hasPermission(user,'view'), hasUpload:user => hasPermission(user,'upload'),
    canManageOrg:(user, org) => isStaff(user) && allows(user, org, 'upload'),
    canDeleteRecords:(user,org) => isAdmin(user) || isHR(user) && Boolean(user.delete_records) && allows(user,org,'upload'),
  };
  return api.access;
}
