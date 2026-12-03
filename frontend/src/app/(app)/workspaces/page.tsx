'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { canManageWorkspaces } from '@/lib/permissions';
import type { User, Workspace } from '@/lib/types';
import { useToast } from '@/components/ui/toast';
import { ProfileAiSettingsModal } from '@/components/profile-ai-settings-modal';

type WorkspaceFilter = 'active' | 'archived' | 'all';

function profileDisplayName(workspace: Workspace): string {
  return workspace.profile?.name?.trim() || workspace.name;
}

function assignedManagers(workspace: Workspace) {
  return (workspace.assignees ?? []).filter((user) => user.role === 'bidder_manager');
}

function assignedBidders(workspace: Workspace) {
  return (workspace.assignees ?? []).filter((user) => user.role === 'bidder');
}

export default function WorkspacesPage() {
  const { user } = useAuth();
  const toast = useToast();
  const admin = canManageWorkspaces(user);
  const bidderManager = user?.role === 'bidder_manager';
  const canEditProfiles = user?.role === 'admin' || user?.role === 'super_admin';

  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [users, setUsers] = useState<User[]>([]);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const [newManager, setNewManager] = useState('');
  const [assigningManager, setAssigningManager] = useState<Workspace | null>(null);
  const [assigningBidder, setAssigningBidder] = useState<Workspace | null>(null);
  const [editingProfile, setEditingProfile] = useState<Workspace | null>(null);
  const [editingAiProfile, setEditingAiProfile] = useState<Workspace | null>(null);
  const [viewingProfile, setViewingProfile] = useState<Workspace | null>(null);
  const [workspaceFilter, setWorkspaceFilter] = useState<WorkspaceFilter>('active');
  const [selectedBidderId, setSelectedBidderId] = useState('all');
  const [selectedManagerId, setSelectedManagerId] = useState('all');

  const workspaceCounts = useMemo(() => ({
    all: workspaces.length,
    active: workspaces.filter((workspace) => !workspace.is_archived).length,
    archived: workspaces.filter((workspace) => workspace.is_archived).length,
  }), [workspaces]);
  const filteredWorkspaces = useMemo(
    () => workspaces.filter((workspace) => (
      (workspaceFilter === 'all'
        || (workspaceFilter === 'archived' ? workspace.is_archived : !workspace.is_archived))
      && (selectedManagerId === 'all'
        || (selectedManagerId === 'unassigned'
          ? assignedManagers(workspace).length === 0
          : assignedManagers(workspace).some((manager) => manager.id === selectedManagerId)))
    )),
    [selectedManagerId, workspaceFilter, workspaces],
  );
  const activeWorkspaceActivity = useMemo(
    () => workspaces.filter((workspace) => !workspace.is_archived),
    [workspaces],
  );
  const bidderActivity = useMemo(() => {
    const bidders = new Map<string, {
      id: string;
      username: string;
      total: number;
      profiles: Array<{ id: string; name: string; count: number }>;
    }>();

    for (const workspace of activeWorkspaceActivity) {
      for (const item of workspace.applied_today_by_user) {
        const bidder = bidders.get(item.user_id) ?? {
          id: item.user_id,
          username: item.username,
          total: 0,
          profiles: [],
        };
        bidder.total += item.count;
        bidder.profiles.push({
          id: workspace.id,
          name: profileDisplayName(workspace),
          count: item.count,
        });
        bidders.set(item.user_id, bidder);
      }
    }

    return [...bidders.values()].sort((a, b) => a.username.localeCompare(b.username));
  }, [activeWorkspaceActivity]);
  const displayedBidderActivity = useMemo(
    () => bidderActivity.filter((bidder) => (
      selectedBidderId === 'all' || bidder.id === selectedBidderId
    )),
    [bidderActivity, selectedBidderId],
  );
  const appliedTodayTotal = useMemo(
    () => displayedBidderActivity.reduce((total, bidder) => total + bidder.total, 0),
    [displayedBidderActivity],
  );

  const load = useCallback(async () => {
    setLoading(true);
    // Assignment controls need users, but the profile list can render independently.
    if (admin || bidderManager) {
      void api.listUsers().then(setUsers).catch((err) => {
        toast.error(err instanceof Error ? err.message : 'Failed to load users');
      });
    }
    try {
      const list = await api.listWorkspaces(true);
      setWorkspaces(list);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to load workspaces');
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [admin, bidderManager]);

  useEffect(() => {
    void load();
  }, [load]);

  async function createWorkspace(e: React.FormEvent) {
    e.preventDefault();
    if (!newName.trim() || !newManager) return;
    setCreating(true);
    try {
      await api.createWorkspace({
        name: newName.trim(),
        owner_user_id: newManager,
        manager_user_id: newManager,
      });
      toast.success(`Created "${newName.trim()}"`);
      setNewName('');
      setNewManager('');
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not create workspace');
    } finally {
      setCreating(false);
    }
  }

  async function removeWorkspace(w: Workspace) {
    const name = profileDisplayName(w);
    const confirmed = window.confirm(
      `Delete "${name}" and all ${w.application_count.toLocaleString()} of its applications?\n\n` +
        'This cannot be undone.',
    );
    if (!confirmed) return;
    try {
      const res = await api.deleteWorkspace(w.id);
      toast.success(`Deleted "${name}" (${res.deleted_applications} applications)`);
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not delete workspace');
    }
  }

  async function toggleArchive(w: Workspace) {
    try {
      await api.updateWorkspace(w.id, { is_archived: !w.is_archived });
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not update workspace');
    }
  }

  return (
    <main className="mx-auto max-w-6xl px-4 py-6">
      <div className="mb-6 flex items-baseline justify-between">
        <div>
          <h1 className="text-lg font-semibold">Dashboard</h1>
          <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">
            Admins assign profiles to bidder managers; managers assign those profiles to bidders on their team.
          </p>
        </div>
      </div>

      {admin && !loading && workspaces.length > 0 && (
        <section className="card mb-6 p-4" aria-labelledby="today-applied-heading">
          <div className="flex flex-wrap items-end justify-between gap-4">
            <div>
              <h2 id="today-applied-heading" className="text-sm font-semibold">
                Today&apos;s applied applications
              </h2>
              <p className="mt-0.5 text-2xs text-gray-500 dark:text-gray-400">Select a bidder to see their profile counts</p>
            </div>
            <label className="label min-w-52">
              Bidder
              <select
                className="input mt-1"
                value={selectedBidderId}
                onChange={(event) => setSelectedBidderId(event.target.value)}
              >
                <option value="all">All bidders ({bidderActivity.reduce((sum, bidder) => sum + bidder.total, 0)})</option>
                {bidderActivity.map((bidder) => (
                  <option key={bidder.id} value={bidder.id}>
                    {bidder.username} ({bidder.total})
                  </option>
                ))}
              </select>
            </label>
            <div className="text-right">
              <p className="text-2xl font-semibold tabular-nums">{appliedTodayTotal.toLocaleString()}</p>
              <p className="text-2xs text-gray-500 dark:text-gray-400">total today</p>
            </div>
          </div>

          <div className="mt-4 space-y-4">
            {displayedBidderActivity.map((bidder) => (
              <div key={bidder.id}>
                <p className="text-sm font-medium">
                  {bidder.username}: total {bidder.total.toLocaleString()}
                </p>
                <div className="mt-1 flex flex-wrap gap-x-2 gap-y-1 text-sm text-gray-700 dark:text-gray-300">
                  {bidder.profiles.map((profile) => (
                    <span key={profile.id}>
                      {profile.name}-{profile.count.toLocaleString()}
                    </span>
                  ))}
                </div>
              </div>
            ))}
            {displayedBidderActivity.length === 0 && (
              <p className="text-sm text-gray-500 dark:text-gray-400">No applications today for this bidder.</p>
            )}
          </div>
        </section>
      )}

      {admin && (
        <form onSubmit={createWorkspace} className="card mb-6 flex flex-wrap items-end gap-3 p-4">
          <div className="min-w-48 flex-1">
            <label className="label" htmlFor="ws-name">
              Profile name
            </label>
            <input
              id="ws-name"
              className="input"
              placeholder="John Applications"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
            />
          </div>
          <div className="min-w-48 flex-1">
            <label className="label" htmlFor="ws-manager">
              Bidder manager
            </label>
            <select
              id="ws-manager"
              className="input"
              value={newManager}
              onChange={(e) => setNewManager(e.target.value)}
            >
              <option value="">Select a bidder manager…</option>
              {users
                .filter((u) => u.is_active && u.role === 'bidder_manager')
                .map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.username}
                  </option>
                ))}
            </select>
          </div>
          <button type="submit" className="btn-primary" disabled={creating || !newName || !newManager}>
            {creating ? 'Creating…' : 'Create profile'}
          </button>
        </form>
      )}

      {!loading && workspaces.length > 0 && (
        <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="Filter workspaces by status">
            {(['active', 'archived', 'all'] as const).map((filter) => (
              <button
                key={filter}
                type="button"
                className={workspaceFilter === filter ? 'btn-primary btn-xs' : 'btn-secondary btn-xs'}
                onClick={() => setWorkspaceFilter(filter)}
                aria-pressed={workspaceFilter === filter}
              >
                {filter[0].toUpperCase() + filter.slice(1)} ({workspaceCounts[filter]})
              </button>
            ))}
          </div>
          {admin && (
            <label className="label min-w-56">
              Profiles by bidder manager
              <select
                className="input mt-1"
                value={selectedManagerId}
                onChange={(event) => setSelectedManagerId(event.target.value)}
              >
                <option value="all">All managers</option>
                <option value="unassigned">Unassigned</option>
                {users.filter((item) => item.role === 'bidder_manager').map((manager) => (
                  <option key={manager.id} value={manager.id}>{manager.username}</option>
                ))}
              </select>
            </label>
          )}
        </div>
      )}

      {loading ? (
        <p className="text-sm text-gray-500 dark:text-gray-400">Loading…</p>
      ) : workspaces.length === 0 ? (
        <div className="card p-8 text-center">
          <p className="text-sm text-gray-600 dark:text-gray-400">
            {admin
              ? 'No workspaces yet. Create one above to get started.'
              : 'No workspaces have been assigned to you yet. Ask an admin for access.'}
          </p>
        </div>
      ) : filteredWorkspaces.length === 0 ? (
        <div className="card p-8 text-center">
          <p className="text-sm text-gray-600 dark:text-gray-400">No {workspaceFilter} workspaces.</p>
        </div>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {filteredWorkspaces.map((w) => (
            <div
              key={w.id}
              className={`card flex flex-col p-4 ${w.is_archived ? 'opacity-60' : ''}`}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <Link
                    href={`/workspaces/${w.id}`}
                    className="block truncate text-sm font-medium hover:underline"
                  >
                    {profileDisplayName(w)}
                  </Link>
                  <p className="mt-0.5 text-2xs text-gray-500 dark:text-gray-400">
                    Assignees: {w.assignees?.length ? w.assignees.map((item) => item.username).join(', ') : w.owner.username}
                    {w.is_archived && ' · archived'}
                  </p>
                  <p className="mt-0.5 text-2xs text-gray-500 dark:text-gray-400">
                    Managers: {assignedManagers(w).length
                      ? assignedManagers(w).map((item) => item.username).join(', ')
                      : w.manager?.username ?? 'Unassigned'}
                  </p>
                  <p className="mt-0.5 text-2xs text-gray-500 dark:text-gray-400">
                    Bidders: {assignedBidders(w).length
                      ? assignedBidders(w).map((item) => item.username).join(', ')
                      : 'Unassigned'}
                  </p>
                  <p className="mt-0.5 text-2xs text-gray-500 dark:text-gray-400">
                    Eligibility checks: {w.profile?.check_job_eligibility === false ? 'Disabled' : 'Enabled'}
                  </p>
                </div>
              </div>

              <p className="mt-3 text-2xl font-semibold tabular-nums">
                {w.application_count.toLocaleString()}
              </p>
              <p className="text-2xs text-gray-500 dark:text-gray-400">applications</p>

              {admin && (
                <div className="mt-3 border-t border-gray-100 dark:border-gray-800 pt-3">
                  <p className="text-2xs font-medium uppercase tracking-wide text-gray-500 dark:text-gray-400">Applied today</p>
                  <p className="mt-1 text-xs text-gray-700 dark:text-gray-300">
                    {w.applied_today_by_user.length > 0
                      ? w.applied_today_by_user
                        .map((item) => `${item.username}(${item.count.toLocaleString()})`)
                        .join(' ')
                      : 'None'}
                  </p>
                </div>
              )}

              <div className="mt-4 flex flex-wrap gap-1.5">
                <Link href={`/workspaces/${w.id}`} className="btn-secondary btn-xs">
                  Open table
                </Link>
                {canEditProfiles && (
                  <button
                    type="button"
                    className="btn-secondary btn-xs"
                    onClick={() => setEditingProfile(w)}
                  >
                    Edit profile
                  </button>
                )}
                {canEditProfiles && w.can_edit && (
                  <button type="button" className="btn-secondary btn-xs" onClick={() => setEditingAiProfile(w)}>
                    AI settings
                  </button>
                )}
                {user?.role === 'bidder_manager' && w.profile && (
                  <button
                    type="button"
                    className="btn-secondary btn-xs"
                    onClick={() => setViewingProfile(w)}
                  >
                    View profile
                  </button>
                )}
                {w.can_edit && (
                  <>
                    <Link href={`/workspaces/${w.id}/add`} className="btn-primary btn-xs">
                      Add application
                    </Link>
                    <Link href={`/workspaces/${w.id}/import`} className="btn-secondary btn-xs">
                      Import Excel/CSV
                    </Link>
                  </>
                )}
                {(admin || (bidderManager && w.can_edit)) && (
                  <button
                    type="button"
                    className="btn-secondary btn-xs"
                    onClick={() => setAssigningManager(w)}
                  >
                    Assign managers
                  </button>
                )}
                {admin && (
                  <>
                    <button
                      type="button"
                      className="btn-secondary btn-xs"
                      onClick={() => toggleArchive(w)}
                    >
                      {w.is_archived ? 'Unarchive' : 'Archive'}
                    </button>
                    <button
                      type="button"
                      className="btn-danger btn-xs"
                      onClick={() => removeWorkspace(w)}
                    >
                      Delete
                    </button>
                  </>
                )}
                {(admin || (bidderManager && w.can_edit)) && (
                  <button
                    type="button"
                    className="btn-primary btn-xs"
                    onClick={() => setAssigningBidder(w)}
                  >
                    Assign bidders
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {assigningManager && (admin || bidderManager) && (
        <ManagerAssignmentModal
          workspace={assigningManager}
          users={users}
          onClose={() => setAssigningManager(null)}
          onChanged={load}
        />
      )}
      {assigningBidder && (admin || bidderManager) && (
        <BidderAssignmentModal
          workspace={assigningBidder}
          users={users}
          onClose={() => setAssigningBidder(null)}
          onChanged={load}
        />
      )}
      {editingProfile && (
        <ProfileModal workspace={editingProfile} onClose={() => setEditingProfile(null)} onChanged={load} />
      )}
      {editingAiProfile && canEditProfiles && (
        <ProfileAiSettingsModal key={editingAiProfile.id} workspaceId={editingAiProfile.id} name={profileDisplayName(editingAiProfile)}
          onClose={() => setEditingAiProfile(null)} />
      )}
      {viewingProfile && (
        <ProfileViewModal workspace={viewingProfile} onClose={() => setViewingProfile(null)} />
      )}
    </main>
  );
}

function ProfileViewModal({ workspace, onClose }: { workspace: Workspace; onClose: () => void }) {
  const profile = workspace.profile;
  if (!profile) return null;
  const personal = profile.personal_info;
  const details = [
    ['Full name', personal.fullName], ['Title', personal.title], ['Email', personal.email],
    ['Phone', personal.phone], ['Location', personal.location], ['Country', personal.country],
    ['Address', [personal.address1, personal.city, personal.county, personal.state, personal.zip].filter(Boolean).join(', ')],
    ['LinkedIn', personal.linkedin], ['U.S. work status', personal.usWorkStatus],
    ['Requires sponsorship', personal.requiresSponsorship],
    ['Authorized to work in U.S.', personal.legallyAuthorizedUs], ['Gender', personal.gender],
    ['Hispanic/Latino', personal.hispanicLatino], ['Race / ethnicity', personal.ethnicity],
    ['Job eligibility checks', profile.check_job_eligibility === false ? 'Disabled' : 'Enabled'],
  ].filter(([, value]) => Boolean(value));

  return (
    <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/30 p-4">
      <div className="card max-h-[90vh] w-full max-w-2xl overflow-y-auto p-5">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 className="text-sm font-semibold">Resume profile — {workspace.owner.username}</h2>
            <p className="mt-0.5 text-2xs text-gray-500 dark:text-gray-400">Read-only · {profile.name}</p>
          </div>
          <button type="button" className="text-gray-400 hover:text-gray-700 dark:hover:text-gray-300" onClick={onClose} aria-label="Close">×</button>
        </div>

        <dl className="mt-4 grid gap-x-6 gap-y-3 sm:grid-cols-2">
          {details.map(([label, value]) => (
            <div key={label}>
              <dt className="text-2xs font-medium uppercase tracking-wide text-gray-500 dark:text-gray-400">{label}</dt>
              <dd className="mt-0.5 whitespace-pre-wrap text-xs text-gray-900 dark:text-gray-100">{value}</dd>
            </div>
          ))}
        </dl>

        <section className="mt-5">
          <h3 className="text-xs font-semibold">Career path</h3>
          <p className="mt-1 whitespace-pre-wrap rounded bg-gray-50 dark:bg-gray-800 p-3 text-xs text-gray-700 dark:text-gray-300">
            {profile.career_path || 'Not provided'}
          </p>
        </section>

        <section className="mt-5 grid gap-5 sm:grid-cols-2">
          <div>
            <h3 className="text-xs font-semibold">Education</h3>
            {profile.education.length ? profile.education.map((item, index) => (
              <p key={index} className="mt-1 text-xs text-gray-700 dark:text-gray-300">
                {[item.degree, item.school, item.year].filter(Boolean).join(' · ')}
              </p>
            )) : <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">Not provided</p>}
          </div>
          <div>
            <h3 className="text-xs font-semibold">Certifications</h3>
            {profile.certifications.length ? profile.certifications.map((item, index) => (
              <p key={index} className="mt-1 text-xs text-gray-700 dark:text-gray-300">
                {[item.name, item.issuer, item.year].filter(Boolean).join(' · ')}
              </p>
            )) : <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">Not provided</p>}
          </div>
        </section>

        <div className="mt-5 flex justify-end">
          <button type="button" className="btn-secondary" onClick={onClose}>Close</button>
        </div>
      </div>
    </div>
  );
}

function ProfileModal({
  workspace,
  onClose,
  onChanged,
}: {
  workspace: Workspace;
  onClose: () => void;
  onChanged: () => Promise<void>;
}) {
  const toast = useToast();
  const profile = workspace.profile;
  const [name, setName] = useState(profile?.name ?? workspace.name);
  const [careerPath, setCareerPath] = useState(profile?.career_path ?? '');
  const [personal, setPersonal] = useState({
    fullName: '', firstName: '', middleName: '', lastName: '',
    title: '', email: '', phone: '', location: '', country: '', linkedin: '',
    address1: '', city: '', county: '', state: '', zip: '',
    gender: '', hispanicLatino: '', ethnicity: '',
    requiresSponsorship: '', legallyAuthorizedUs: '', usWorkStatus: '',
    ...(profile?.personal_info ?? {}),
  });
  const [education, setEducation] = useState(profile?.education ?? [{ degree: '', school: '', year: '' }]);
  const [certifications, setCertifications] = useState(profile?.certifications ?? []);
  const [updateHeadline, setUpdateHeadline] = useState(profile?.update_headline ?? true);
  const [useGeneratedRoleTitles, setUseGeneratedRoleTitles] = useState(profile?.use_generated_role_titles ?? true);
  const [checkJobEligibility, setCheckJobEligibility] = useState(profile?.check_job_eligibility ?? true);
  const [busy, setBusy] = useState(false);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const composedFullName = [personal.firstName, personal.middleName, personal.lastName]
        .map((value) => value.trim())
        .filter(Boolean)
        .join(' ');
      await api.updateWorkspace(workspace.id, {
        profile_name: name,
        career_path: careerPath,
        full_name: personal.fullName.trim() || composedFullName,
        first_name: personal.firstName,
        middle_name: personal.middleName,
        last_name: personal.lastName,
        title: personal.title,
        email: personal.email,
        phone: personal.phone,
        location: personal.location,
        country: /^(?:US|USA|United States(?: of America)?)$/i.test(personal.country.trim()) ? 'United States' : personal.country,
        address1: personal.address1,
        city: personal.city,
        county: personal.county,
        state: personal.state,
        zip: personal.zip,
        linkedin: personal.linkedin,
        gender: personal.gender,
        hispanic_latino: personal.hispanicLatino,
        ethnicity: personal.ethnicity,
        requires_sponsorship: personal.requiresSponsorship,
        legally_authorized_us: personal.legallyAuthorizedUs,
        us_work_status: personal.usWorkStatus,
        education,
        certifications,
        update_headline: updateHeadline,
        use_generated_role_titles: useGeneratedRoleTitles,
        check_job_eligibility: checkJobEligibility,
      });
      toast.success('Profile saved');
      await onChanged();
      onClose();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not save profile');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/30 p-4">
      <form onSubmit={save} className="card max-h-[90vh] w-full max-w-2xl overflow-y-auto p-5">
        <h2 className="text-sm font-semibold">Edit resume profile</h2>
        <label className="mt-4 flex items-center gap-2 text-xs text-gray-700 dark:text-gray-300">
          <input type="checkbox" checked={checkJobEligibility} onChange={(e) => setCheckJobEligibility(e.target.checked)} aria-describedby="job-eligibility-help" />
          Check job eligibility
        </label>
        <p id="job-eligibility-help" className="mt-1 text-xs text-gray-500 dark:text-gray-400">
          Turn off to generate resumes for this profile without checking job eligibility.
        </p>
        <div className="mt-4 grid gap-3 sm:grid-cols-2">
          <ProfileInput label="Profile name" value={name} onChange={setName} />
          <ProfileInput
            label="Full name"
            value={personal.fullName}
            onChange={(v) => {
              const parts = v.trim().split(/\s+/).filter(Boolean);
              setPersonal({
                ...personal,
                fullName: v,
                firstName: parts[0] || '',
                middleName: parts.length > 2 ? parts.slice(1, -1).join(' ') : '',
                lastName: parts.length > 1 ? parts.at(-1) || '' : '',
              });
            }}
          />
          <ProfileInput label="First name (application autofill)" value={personal.firstName} onChange={(v) => setPersonal({ ...personal, firstName: v })} />
          <ProfileInput label="Middle name (application autofill)" value={personal.middleName} onChange={(v) => setPersonal({ ...personal, middleName: v })} />
          <ProfileInput label="Last name (application autofill)" value={personal.lastName} onChange={(v) => setPersonal({ ...personal, lastName: v })} />
          <ProfileInput label="Title" value={personal.title} onChange={(v) => setPersonal({ ...personal, title: v })} />
          <ProfileInput label="Email" type="email" value={personal.email} onChange={(v) => setPersonal({ ...personal, email: v })} />
          <ProfileInput label="Phone" value={personal.phone} onChange={(v) => setPersonal({ ...personal, phone: v })} />
          <ProfileInput label="Location" value={personal.location} onChange={(v) => setPersonal({ ...personal, location: v })} />
          <ProfileInput label="Country" value={personal.country} onChange={(v) => setPersonal({ ...personal, country: v })} />
          <ProfileInput label="Street address (Address 1)" value={personal.address1} onChange={(v) => setPersonal({ ...personal, address1: v })} />
          <ProfileInput label="City" value={personal.city} onChange={(v) => setPersonal({ ...personal, city: v })} />
          <ProfileInput label="County" value={personal.county} onChange={(v) => setPersonal({ ...personal, county: v })} />
          <ProfileInput label="State / province" value={personal.state} onChange={(v) => setPersonal({ ...personal, state: v })} />
          <ProfileInput label="ZIP / postal code" value={personal.zip} onChange={(v) => setPersonal({ ...personal, zip: v })} />
          <ProfileInput label="LinkedIn" value={personal.linkedin} onChange={(v) => setPersonal({ ...personal, linkedin: v })} />
          <ProfileSelect
            label="U.S. work status (application autofill)"
            value={personal.usWorkStatus}
            options={['US Citizen', 'Green Card', 'Other']}
            onChange={(v) => setPersonal({ ...personal, usWorkStatus: v })}
          />
          <ProfileSelect
            label="Require employment sponsorship now or later"
            value={personal.requiresSponsorship}
            options={['Yes', 'No']}
            onChange={(v) => setPersonal({ ...personal, requiresSponsorship: v })}
          />
          <ProfileSelect
            label="Legally authorized to work in the US"
            value={personal.legallyAuthorizedUs}
            options={['Yes', 'No']}
            onChange={(v) => setPersonal({ ...personal, legallyAuthorizedUs: v })}
          />
          <ProfileSelect
            label="Gender (application autofill)"
            value={personal.gender}
            options={['Male', 'Female', 'Non-binary', 'Decline To Self Identify']}
            onChange={(v) => setPersonal({ ...personal, gender: v })}
          />
          <ProfileSelect
            label="Hispanic/Latino (application autofill)"
            value={personal.hispanicLatino}
            options={['Yes', 'No', 'Decline To Self Identify']}
            onChange={(v) => setPersonal({ ...personal, hispanicLatino: v })}
          />
          <ProfileSelect
            label="Race / ethnicity (especially when Hispanic/Latino is No)"
            value={personal.ethnicity}
            options={[
              'American Indian or Alaskan Native', 'Asian', 'Black or African American',
              'Hispanic or Latino', 'White', 'Native Hawaiian or Other Pacific Islander',
              'Two or More Races', 'Decline To Self Identify',
            ]}
            onChange={(v) => setPersonal({ ...personal, ethnicity: v })}
          />
        </div>
        <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">
          U.S. work status is optional, used only for application autofill, and is never inferred by AI.
        </p>
        <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">
          Application autofill always selects “I am not a protected veteran” for veteran status. Demographic values are optional and are never inferred by AI.
        </p>
        <label className="label mt-4" htmlFor="career-path">Career path</label>
        <textarea id="career-path" className="input mt-1 min-h-32 font-mono text-xs" value={careerPath} onChange={(e) => setCareerPath(e.target.value)} />
        <div className="mt-3 space-y-2">
          <label className="flex items-center gap-2 text-xs text-gray-700 dark:text-gray-300">
            <input type="checkbox" checked={updateHeadline} onChange={(e) => setUpdateHeadline(e.target.checked)} />
            Update headline from generated resume
          </label>
          <label className="flex items-center gap-2 text-xs text-gray-700 dark:text-gray-300">
            <input type="checkbox" checked={useGeneratedRoleTitles} onChange={(e) => setUseGeneratedRoleTitles(e.target.checked)} />
            Use AI-generated job titles
          </label>
        </div>
        <h3 className="mt-4 text-xs font-semibold">Education</h3>
        {education.map((item, index) => (
          <div key={index} className="mt-2 grid gap-2 sm:grid-cols-[1fr_1fr_8rem_auto]">
            <ProfileInput label="Degree" value={item.degree} onChange={(v) => setEducation(education.map((x, i) => i === index ? { ...x, degree: v } : x))} />
            <ProfileInput label="School" value={item.school} onChange={(v) => setEducation(education.map((x, i) => i === index ? { ...x, school: v } : x))} />
            <ProfileInput label="Year" value={item.year} onChange={(v) => setEducation(education.map((x, i) => i === index ? { ...x, year: v } : x))} />
            <button type="button" className="btn-danger btn-xs self-end" onClick={() => setEducation(education.filter((_, i) => i !== index))}>Remove</button>
          </div>
        ))}
        <button type="button" className="btn-secondary btn-xs mt-2" onClick={() => setEducation([...education, { degree: '', school: '', year: '' }])}>Add education</button>
        <h3 className="mt-4 text-xs font-semibold">Certifications</h3>
        {certifications.map((item, index) => (
          <div key={index} className="mt-2 grid gap-2 sm:grid-cols-[1fr_1fr_8rem_auto]">
            <ProfileInput label="Name" value={item.name} onChange={(v) => setCertifications(certifications.map((x, i) => i === index ? { ...x, name: v } : x))} />
            <ProfileInput label="Issuer" value={item.issuer} onChange={(v) => setCertifications(certifications.map((x, i) => i === index ? { ...x, issuer: v } : x))} />
            <ProfileInput label="Year" value={item.year} onChange={(v) => setCertifications(certifications.map((x, i) => i === index ? { ...x, year: v } : x))} />
            <button type="button" className="btn-danger btn-xs self-end" onClick={() => setCertifications(certifications.filter((_, i) => i !== index))}>Remove</button>
          </div>
        ))}
        <button type="button" className="btn-secondary btn-xs mt-2" onClick={() => setCertifications([...certifications, { name: '', issuer: '', year: '' }])}>Add certification</button>
        <div className="mt-5 flex justify-end gap-2">
          <button type="button" className="btn-secondary" onClick={onClose} disabled={busy}>Cancel</button>
          <button type="submit" className="btn-primary" disabled={busy}>{busy ? 'Saving…' : 'Save profile'}</button>
        </div>
      </form>
    </div>
  );
}

function ProfileInput({ label, value, onChange, type = 'text' }: { label: string; value: string; onChange: (value: string) => void; type?: string }) {
  return <label className="label">{label}<input type={type} className="input mt-1" value={value} onChange={(e) => onChange(e.target.value)} /></label>;
}

function ProfileSelect({ label, value, options, onChange }: { label: string; value: string; options: string[]; onChange: (value: string) => void }) {
  return (
    <label className="label">
      {label}
      <select className="input mt-1" value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">Do not autofill</option>
        {options.map((option) => <option key={option} value={option}>{option}</option>)}
      </select>
    </label>
  );
}

function ManagerAssignmentModal({
  workspace,
  users,
  onClose,
  onChanged,
}: {
  workspace: Workspace;
  users: User[];
  onClose: () => void;
  onChanged: () => Promise<void>;
}) {
  const toast = useToast();
  const [managerIds, setManagerIds] = useState<string[]>(assignedManagers(workspace).map((manager) => manager.id));
  const [busy, setBusy] = useState(false);
  const managers = users.filter((item) => item.role === 'bidder_manager' && item.is_active);

  async function save() {
    setBusy(true);
    try {
      await api.assignWorkspaceManagers(workspace.id, managerIds);
      toast.success('Profile managers saved');
      await onChanged();
      onClose();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not assign manager');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/30 p-4">
      <div className="card w-full max-w-md p-5">
        <h2 className="text-sm font-semibold">Assign manager — {profileDisplayName(workspace)}</h2>
        <p className="mt-1 text-2xs text-gray-500 dark:text-gray-400">
          The selected manager can view this profile and assign it to one of their bidders.
        </p>
        <label className="label mt-4" htmlFor="profile-manager">Bidder manager</label>
        <select
          id="profile-manager"
          className="input"
          multiple
          size={Math.min(Math.max(managers.length, 3), 8)}
          value={managerIds}
          onChange={(event) => setManagerIds(Array.from(event.currentTarget.selectedOptions, (option) => option.value))}
        >
          {managers.map((manager) => (
            <option key={manager.id} value={manager.id}>{manager.username}</option>
          ))}
        </select>
        <div className="mt-5 flex justify-end gap-2">
          <button type="button" className="btn-secondary" onClick={onClose} disabled={busy}>Cancel</button>
          <button type="button" className="btn-primary" onClick={() => void save()} disabled={busy || managerIds.length === 0}>
            {busy ? 'Saving…' : 'Save managers'}
          </button>
        </div>
      </div>
    </div>
  );
}

function BidderAssignmentModal({
  workspace,
  users,
  onClose,
  onChanged,
}: {
  workspace: Workspace;
  users: User[];
  onClose: () => void;
  onChanged: () => Promise<void>;
}) {
  const toast = useToast();
  const eligibleBidders = users.filter((item) => item.role === 'bidder' && item.is_active);
  const [bidderIds, setBidderIds] = useState<string[]>(assignedBidders(workspace).map((bidder) => bidder.id));
  const [busy, setBusy] = useState(false);

  async function save() {
    setBusy(true);
    try {
      await api.assignWorkspaceBidders(workspace.id, bidderIds);
      toast.success('Profile bidders saved');
      await onChanged();
      onClose();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not assign bidder');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/30 p-4">
      <div className="card w-full max-w-md p-5">
        <h2 className="text-sm font-semibold">Choose assignee — {profileDisplayName(workspace)}</h2>
        <p className="mt-1 text-2xs text-gray-500 dark:text-gray-400">
          Work on this profile yourself or assign it to an active bidder allocated to you.
        </p>
        <label className="label mt-4" htmlFor="profile-bidder">Profile assignee</label>
        <select
          id="profile-bidder"
          className="input"
          multiple
          size={Math.min(Math.max(eligibleBidders.length, 3), 8)}
          value={bidderIds}
          onChange={(event) => setBidderIds(Array.from(event.currentTarget.selectedOptions, (option) => option.value))}
        >
          {eligibleBidders.map((bidder) => (
            <option key={bidder.id} value={bidder.id}>{bidder.username}</option>
          ))}
        </select>
        {eligibleBidders.length === 0 && (
          <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">No active bidders are allocated to you yet.</p>
        )}
        <div className="mt-5 flex justify-end gap-2">
          <button type="button" className="btn-secondary" onClick={onClose} disabled={busy}>Cancel</button>
          <button
            type="button"
            className="btn-primary"
            onClick={() => void save()}
            disabled={busy || bidderIds.length === 0}
          >
            {busy ? 'Saving…' : 'Save bidders'}
          </button>
        </div>
      </div>
    </div>
  );
}

