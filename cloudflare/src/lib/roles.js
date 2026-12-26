export const ROLES = Object.freeze({
  OWNER: 'owner',
  MANAGER: 'manager',
  FRONT_DESK: 'front_desk',
  TRAINER: 'trainer'
});

export const ALL_ROLES = Object.freeze(Object.values(ROLES));
export const FULL_ACCESS_ROLES = Object.freeze([ROLES.OWNER, ROLES.MANAGER]);

export const ROLE_DETAILS = Object.freeze({
  [ROLES.OWNER]: {
    label: 'Owner',
    description: 'Full access to financials, members, settings, and staff access.',
    permissions: ['dashboard:read', 'financials:read', 'members:manage', 'settings:manage', 'users:manage', 'attendance:manage', 'pt:manage']
  },
  [ROLES.MANAGER]: {
    label: 'Manager',
    description: 'Full operational access to financials, members, settings, and staff access.',
    permissions: ['dashboard:read', 'financials:read', 'members:manage', 'settings:manage', 'users:manage', 'attendance:manage', 'pt:manage']
  },
  [ROLES.FRONT_DESK]: {
    label: 'Front Desk',
    description: 'Check-in kiosk, recent attendance, and assisted member lookup only.',
    permissions: ['attendance:manage', 'members:lookup']
  },
  [ROLES.TRAINER]: {
    label: 'Trainer',
    description: 'Access only to assigned personal-training clients and PT session usage.',
    permissions: ['pt:assigned:read', 'pt:assigned:update']
  }
});

export const ROLE_SELECTION_OPTIONS = Object.freeze([
  { id: 'owner_manager', label: 'Owner / Manager', roles: [ROLES.OWNER, ROLES.MANAGER] },
  { id: 'front_desk', label: 'Front Desk', roles: [ROLES.FRONT_DESK] },
  { id: 'trainer', label: 'Trainer', roles: [ROLES.TRAINER] }
]);

export function isFullAccessRole(role) {
  return FULL_ACCESS_ROLES.includes(role);
}

export function roleDetails(role) {
  return ROLE_DETAILS[role] || { label: 'Staff', description: '', permissions: [] };
}

export function actorTypeForRole(role) {
  return role === ROLES.OWNER ? 'Owner' : 'Staff';
}

export function validateRoleSelection(userRole, selectedRole) {
  if (!selectedRole || typeof selectedRole !== 'string' || !selectedRole.trim()) {
    return { valid: true };
  }
  const selectedOption = ROLE_SELECTION_OPTIONS.find((opt) => opt.id === selectedRole.trim());
  if (!selectedOption || selectedOption.roles.includes(userRole)) {
    return { valid: true };
  }
  const actualOption = ROLE_SELECTION_OPTIONS.find((opt) => opt.roles.includes(userRole));
  const actualLabel = actualOption?.label || roleDetails(userRole).label || 'Staff';
  return {
    valid: false,
    error: `This account is registered as ${actualLabel}, not ${selectedOption.label}. Pick the correct role and try again.`
  };
}
