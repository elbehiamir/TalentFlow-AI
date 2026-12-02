import test from 'node:test';
import assert from 'node:assert/strict';
import { getRoleLabel, getUserInitials, normalizeInviteInput, normalizeRoleChangeInput } from '../src/admin-users-model.js';

test('normalizes an invite email without altering the password', () => {
  const result = normalizeInviteInput({
    email: '  Recruiter.Name@Example.COM ',
    password: 'A secure temporary password',
    role: 'recruiter'
  });

  assert.deepEqual(result, {
    value: {
      email: 'recruiter.name@example.com',
      password: 'A secure temporary password',
      role: 'recruiter'
    }
  });
});

test('rejects invalid email addresses and unsupported administrator invites', () => {
  assert.match(normalizeInviteInput({
    email: 'not-an-email',
    password: 'A secure temporary password',
    role: 'recruiter'
  }).error, /email/i);

  assert.match(normalizeInviteInput({
    email: 'admin@example.com',
    password: 'A secure temporary password',
    role: 'admin'
  }).error, /role/i);
});

test('enforces the same password length boundaries as the API', () => {
  assert.match(normalizeInviteInput({
    email: 'user@example.com',
    password: 'short',
    role: 'recruiter'
  }).error, /12 and 128/);

  assert.match(normalizeInviteInput({
    email: 'user@example.com',
    password: 'x'.repeat(129),
    role: 'hiring_manager'
  }).error, /12 and 128/);
});

test('accepts only recruiter and hiring-manager role changes', () => {
  assert.deepEqual(normalizeRoleChangeInput('recruiter'), { value: 'recruiter' });
  assert.deepEqual(normalizeRoleChangeInput('hiring_manager'), { value: 'hiring_manager' });
  assert.match(normalizeRoleChangeInput('admin').error, /recruiter or hiring manager/i);
  assert.match(normalizeRoleChangeInput('unknown').error, /recruiter or hiring manager/i);
});

test('derives stable initials from an email local part', () => {
  assert.equal(getUserInitials('amir.elbehi@example.com'), 'AE');
  assert.equal(getUserInitials('recruiter@example.com'), 'RE');
  assert.equal(getUserInitials(''), 'U');
});

test('maps only known workspace roles to display labels', () => {
  assert.equal(getRoleLabel('admin'), 'Administrator');
  assert.equal(getRoleLabel('recruiter'), 'Recruiter');
  assert.equal(getRoleLabel('hiring_manager'), 'Hiring manager');
  assert.equal(getRoleLabel('unexpected'), 'Unknown role');
});
