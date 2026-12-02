const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ALLOWED_INVITE_ROLES = new Set(['recruiter', 'hiring_manager']);

export function normalizeInviteInput(input = {}) {
  const email = typeof input.email === 'string' ? input.email.trim().toLowerCase() : '';
  const password = typeof input.password === 'string' ? input.password : '';
  const role = input.role;

  if (!EMAIL_PATTERN.test(email) || email.length > 254) {
    return { error: 'Enter a valid work email address.' };
  }
  if (password.length < 12 || password.length > 128) {
    return { error: 'Password must contain between 12 and 128 characters.' };
  }
  if (!ALLOWED_INVITE_ROLES.has(role)) {
    return { error: 'Choose a supported workspace role: recruiter or hiring manager.' };
  }

  return { value: { email, password, role } };
}

export function normalizeRoleChangeInput(role) {
  if (!ALLOWED_INVITE_ROLES.has(role)) {
    return { error: 'Choose a supported workspace role: recruiter or hiring manager.' };
  }
  return { value: role };
}

export function getUserInitials(email) {
  const localPart = typeof email === 'string' ? email.split('@')[0] || '' : '';
  const parts = localPart.split(/[._+-]+/).filter(Boolean);
  if (!parts.length) return 'U';
  if (parts.length > 1) return (parts[0][0] + parts[1][0]).toUpperCase();
  return parts[0].slice(0, 2).toUpperCase();
}

export function getRoleLabel(role) {
  if (role === 'admin') return 'Administrator';
  if (role === 'recruiter') return 'Recruiter';
  if (role === 'hiring_manager') return 'Hiring manager';
  return 'Unknown role';
}
