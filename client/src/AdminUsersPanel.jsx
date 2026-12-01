import { useCallback, useEffect, useState } from 'react';
import {
  CheckCircle2, Clock3, LockKeyhole, Mail, Plus, Power, RefreshCw,
  ShieldCheck, UserCog, UserPlus, X
} from 'lucide-react';
import { apiRequest } from './api.js';
import { getRoleLabel, getUserInitials, normalizeInviteInput, normalizeRoleChangeInput } from './admin-users-model.js';

const EMPTY_INVITE = { email: '', password: '', role: 'recruiter' };

function formatDate(value) {
  if (!value) return 'Date unavailable';
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? 'Date unavailable'
    : new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(date);
}

function Dialog({ title, onClose, children }) {
  return (
    <div className="admin-dialog-backdrop" onMouseDown={event => {
      if (event.target === event.currentTarget) onClose();
    }}>
      <section className="admin-dialog" role="dialog" aria-modal="true" aria-labelledby="admin-dialog-title">
        <div className="admin-dialog-heading">
          <h2 id="admin-dialog-title">{title}</h2>
          <button className="icon-button" type="button" onClick={onClose} aria-label="Close dialog">
            <X size={18}/>
          </button>
        </div>
        {children}
      </section>
    </div>
  );
}

export default function AdminUsersPanel({ onNotify = () => {} }) {
  const [users, setUsers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [inviteOpen, setInviteOpen] = useState(false);
  const [inviteForm, setInviteForm] = useState(EMPTY_INVITE);
  const [inviteError, setInviteError] = useState('');
  const [inviteBusy, setInviteBusy] = useState(false);
  const [pendingUser, setPendingUser] = useState(null);
  const [statusBusy, setStatusBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const [pendingRoleUser, setPendingRoleUser] = useState(null);
  const [nextRole, setNextRole] = useState('recruiter');
  const [roleBusy, setRoleBusy] = useState(false);
  const [roleError, setRoleError] = useState('');

  const loadUsers = useCallback(async (quiet = false) => {
    if (quiet) setRefreshing(true);
    else setLoading(true);
    setLoadError('');
    try {
      const result = await apiRequest('/users');
      setUsers(Array.isArray(result.users) ? result.users : []);
    } catch (error) {
      setLoadError(error.message || 'Unable to load workspace accounts.');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    loadUsers();
  }, [loadUsers]);

  const submitInvite = async event => {
    event.preventDefault();
    setInviteError('');
    const parsed = normalizeInviteInput(inviteForm);
    if (parsed.error) {
      setInviteError(parsed.error);
      return;
    }

    setInviteBusy(true);
    try {
      await apiRequest('/users', {
        method: 'POST',
        body: JSON.stringify(parsed.value)
      });
      setInviteOpen(false);
      setInviteForm(EMPTY_INVITE);
      await loadUsers(true);
      onNotify('Workspace account created. Share its temporary password securely.');
    } catch (error) {
      setInviteError(error.message || 'Unable to create this account.');
    } finally {
      setInviteBusy(false);
    }
  };

  const confirmStatusChange = async () => {
    if (!pendingUser) return;
    const isActive = !pendingUser.is_active;
    setStatusBusy(true);
    setActionError('');
    try {
      const result = await apiRequest(`/users/${pendingUser.id}/status`, {
        method: 'PATCH',
        body: JSON.stringify({ isActive })
      });
      setUsers(current => current.map(user =>
        user.id === result.user.id ? { ...user, ...result.user } : user
      ));
      setPendingUser(null);
      onNotify(isActive
        ? 'Account activated. The user must sign in again.'
        : `Account deactivated. ${result.sessionsRevoked} active session(s) revoked.`);
    } catch (error) {
      setActionError(error.message || 'Unable to update this account.');
    } finally {
      setStatusBusy(false);
    }
  };

  const confirmRoleChange = async () => {
    if (!pendingRoleUser) return;
    setRoleError('');
    const parsed = normalizeRoleChangeInput(nextRole);
    if (parsed.error) {
      setRoleError(parsed.error);
      return;
    }
    if (parsed.value === pendingRoleUser.role) {
      setRoleError('Choose a different role before confirming.');
      return;
    }

    setRoleBusy(true);
    try {
      const result = await apiRequest('/users/' + pendingRoleUser.id + '/role', {
        method: 'PATCH',
        body: JSON.stringify({ role: parsed.value })
      });
      setUsers(current => current.map(user =>
        user.id === result.user.id ? { ...user, ...result.user } : user
      ));
      setPendingRoleUser(null);
      onNotify(
        'Role changed to ' + getRoleLabel(result.user.role) + '. ' +
        result.sessionsRevoked + ' active session(s) revoked; a fresh sign-in is required.'
      );
    } catch (error) {
      setRoleError(error.message || 'Unable to change this account role.');
    } finally {
      setRoleBusy(false);
    }
  };

  const activeCount = users.filter(user => user.is_active).length;
  const recruiterCount = users.filter(user => user.role === 'recruiter').length;
  const managerCount = users.filter(user => user.role === 'hiring_manager').length;

  return (
    <>
      <section className="panel full-panel admin-users-panel">
        <div className="panel-heading admin-users-heading">
          <div>
            <h2>Workspace members</h2>
            <p>Manage access for recruiters and hiring managers</p>
          </div>
          <div className="admin-users-toolbar">
            <button className="button secondary" type="button" onClick={() => loadUsers(true)} disabled={refreshing || loading}>
              <RefreshCw size={14}/>{refreshing ? 'Refreshing…' : 'Refresh'}
            </button>
            <button className="button primary" type="button" onClick={() => {
              setInviteError('');
              setInviteOpen(true);
            }}>
              <UserPlus size={15}/> Add member
            </button>
          </div>
        </div>

        <div className="admin-user-metrics" aria-label="Workspace account summary">
          <div><span>Total accounts</span><strong>{users.length}</strong></div>
          <div><span>Active accounts</span><strong>{activeCount}</strong></div>
          <div><span>Recruiters / Managers</span><strong>{recruiterCount} / {managerCount}</strong></div>
        </div>

        {loadError && (
          <div className="error-banner" role="alert">
            <span>{loadError}</span>
            <button className="button secondary" type="button" onClick={() => loadUsers()}>Retry</button>
          </div>
        )}

        {loading ? (
          <div className="loading-line"><RefreshCw size={15}/> Loading workspace accounts…</div>
        ) : users.length ? (
          <div className="admin-users-grid">
            {users.map(account => (
              <article className="admin-user-card" key={account.id}>
                <div className="admin-user-card-top">
                  <div className="admin-user-identity">
                    <span className="admin-user-avatar">{getUserInitials(account.email)}</span>
                    <div className="admin-user-copy">
                      <strong title={account.email}>{account.email}</strong>
                      <small>Added {formatDate(account.created_at)}</small>
                    </div>
                  </div>
                  <span className={account.is_active ? 'admin-account-status active' : 'admin-account-status inactive'}>
                    <i/>{account.is_active ? 'Active' : 'Disabled'}
                  </span>
                </div>

                <div className="admin-user-card-meta">
                  <span className="admin-role-chip">{getRoleLabel(account.role)}</span>
                  {account.role === 'admin' && (
                    <span className="admin-protected-label"><ShieldCheck size={13}/> Protected administrator</span>
                  )}
                </div>

                <div className="admin-user-card-actions">
                  {account.role === 'admin' ? (
                    <span className="admin-protected-note"><LockKeyhole size={13}/> Administrator access is protected</span>
                  ) : (
                    <>
                      <button
                        className="admin-role-button"
                        type="button"
                        onClick={() => {
                          setRoleError('');
                          setPendingRoleUser(account);
                          setNextRole(account.role === 'recruiter' ? 'hiring_manager' : 'recruiter');
                        }}
                      >
                        <UserCog size={14}/> Change role
                      </button>
                      <button
                        className={account.is_active ? 'admin-status-button deactivate' : 'admin-status-button activate'}
                        type="button"
                        onClick={() => {
                          setActionError('');
                          setPendingUser(account);
                        }}
                      >
                        {account.is_active ? <Power size={14}/> : <CheckCircle2 size={14}/>}
                        {account.is_active ? 'Deactivate account' : 'Activate account'}
                      </button>
                    </>
                  )}
                </div>
              </article>
            ))}
          </div>
        ) : !loadError ? (
          <div className="admin-users-empty">
            <span><Mail size={20}/></span>
            <strong>No workspace members yet</strong>
            <p>Create a recruiter or hiring manager account to start collaborating.</p>
          </div>
        ) : null}

        <p className="admin-users-footnote">
          <ShieldCheck size={14}/>
          Passwords are never displayed. Deactivating an account revokes all active sessions; reactivation requires a fresh sign-in.
        </p>
      </section>

      {inviteOpen && (
        <Dialog title="Add workspace member" onClose={() => {
          if (!inviteBusy) setInviteOpen(false);
        }}>
          <form className="data-form" onSubmit={submitInvite}>
            <label htmlFor="admin-invite-email">Work email
              <input
                id="admin-invite-email"
                type="email"
                autoComplete="email"
                required
                maxLength={254}
                value={inviteForm.email}
                onChange={event => setInviteForm(current => ({ ...current, email: event.target.value }))}
                placeholder="name@company.com"
              />
            </label>
            <label htmlFor="admin-invite-password">Temporary password
              <input
                id="admin-invite-password"
                type="password"
                autoComplete="new-password"
                required
                minLength={12}
                maxLength={128}
                value={inviteForm.password}
                onChange={event => setInviteForm(current => ({ ...current, password: event.target.value }))}
                placeholder="At least 12 characters"
              />
            </label>
            <label htmlFor="admin-invite-role">Workspace role
              <select
                id="admin-invite-role"
                value={inviteForm.role}
                onChange={event => setInviteForm(current => ({ ...current, role: event.target.value }))}
              >
                <option value="recruiter">Recruiter — manage candidates and jobs</option>
                <option value="hiring_manager">Hiring manager — read-only access</option>
              </select>
            </label>
            <p className="admin-dialog-note"><LockKeyhole size={14}/> Admin accounts cannot be created from this form. The temporary password is sent only to the API and is never shown after submission.</p>
            {inviteError && <div className="auth-error" role="alert">{inviteError}</div>}
            <div className="form-actions">
              <button type="button" className="button secondary" onClick={() => setInviteOpen(false)} disabled={inviteBusy}>Cancel</button>
              <button className="button primary" disabled={inviteBusy}>
                <Plus size={14}/>{inviteBusy ? 'Creating…' : 'Create account'}
              </button>
            </div>
          </form>
        </Dialog>
      )}

      {pendingUser && (
        <Dialog
          title={pendingUser.is_active ? 'Deactivate workspace account?' : 'Activate workspace account?'}
          onClose={() => {
            if (!statusBusy) {
              setPendingUser(null);
              setActionError('');
            }
          }}
        >
          <div className="admin-confirm-content">
            <div className={pendingUser.is_active ? 'admin-confirm-icon warning' : 'admin-confirm-icon success'}>
              {pendingUser.is_active ? <Power size={19}/> : <CheckCircle2 size={19}/>}
            </div>
            <p>
              {pendingUser.is_active
                ? <> <strong>{pendingUser.email}</strong> will lose workspace access immediately. All active sessions will be revoked.</>
                : <> <strong>{pendingUser.email}</strong> will be able to sign in again. Previously revoked sessions will remain invalid.</>}
            </p>
            {actionError && <div className="auth-error" role="alert">{actionError}</div>}
            <div className="form-actions">
              <button className="button secondary" type="button" onClick={() => setPendingUser(null)} disabled={statusBusy}>Cancel</button>
              <button
                className={pendingUser.is_active ? 'button admin-danger-confirm' : 'button primary'}
                type="button"
                onClick={confirmStatusChange}
                disabled={statusBusy}
              >
                {statusBusy ? 'Updating…' : pendingUser.is_active ? 'Deactivate account' : 'Activate account'}
              </button>
            </div>
          </div>
        </Dialog>
      )}

      {pendingRoleUser && (
        <Dialog
          title="Change workspace role?"
          onClose={() => {
            if (!roleBusy) {
              setPendingRoleUser(null);
              setRoleError('');
            }
          }}
        >
          <div className="admin-confirm-content">
            <div className="admin-confirm-icon"><UserCog size={19}/></div>
            <p>
              Update access for <strong>{pendingRoleUser.email}</strong>. Current role: <strong>{getRoleLabel(pendingRoleUser.role)}</strong>.
            </p>
            <label className="admin-role-select" htmlFor="admin-next-role">
              New role
              <select
                id="admin-next-role"
                value={nextRole}
                onChange={event => setNextRole(event.target.value)}
              >
                <option value="recruiter">Recruiter — manage candidates and jobs</option>
                <option value="hiring_manager">Hiring manager — read-only access</option>
              </select>
            </label>
            <p className="admin-dialog-note"><LockKeyhole size={14}/> Changing a role revokes every active session. The member must sign in again to receive the updated permissions.</p>
            {roleError && <div className="auth-error" role="alert">{roleError}</div>}
            <div className="form-actions">
              <button className="button secondary" type="button" onClick={() => setPendingRoleUser(null)} disabled={roleBusy}>Cancel</button>
              <button className="button primary" type="button" onClick={confirmRoleChange} disabled={roleBusy || nextRole === pendingRoleUser.role}>
                {roleBusy ? 'Updating…' : 'Confirm role change'}
              </button>
            </div>
          </div>
        </Dialog>
      )}
    </>
  );
}
