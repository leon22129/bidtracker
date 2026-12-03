import { ForbiddenException } from '@nestjs/common';
import { WorkspacesService } from './workspaces.service';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { UpdateWorkspaceDto } from './dto/workspace.dto';

describe('WorkspacesService', () => {
  const prisma = {
    workspace: { findUnique: jest.fn(), update: jest.fn() },
    resumeProfile: { update: jest.fn(), findUnique: jest.fn() },
  };
  const access = {
    assertCanEdit: jest.fn(),
    assertCanView: jest.fn(),
    visibleWorkspaceIds: jest.fn(),
  };
  const conversationCleanup = { deleteForWorkspaceOrThrow: jest.fn() };

  beforeEach(() => jest.clearAllMocks());

  it.each(['bidder', 'bidder_manager'] as const)('prevents a %s from changing profile eligibility through either update endpoint', async (role) => {
    const service = new WorkspacesService(prisma as never, access as never, conversationCleanup as never);
    const actor = { id: 'u-1', username: 'user', email: 'user@example.test', role };
    prisma.workspace.findUnique.mockResolvedValue({ id: 'w-1', name: 'Workspace' });
    for (const enabled of [true, false]) {
      await expect(service.updateProfile('p-1', { check_job_eligibility: enabled }, actor)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(service.update('w-1', { check_job_eligibility: enabled }, actor)).rejects.toBeInstanceOf(ForbiddenException);
    }
    expect(prisma.resumeProfile.update).not.toHaveBeenCalled();
  });

  it.each(['admin', 'super_admin'] as const)('lets a %s save and read eligibility settings through both update endpoints', async (role) => {
    const actor = { id: 'admin-1', username: 'admin', email: 'admin@example.test', role };
    const profile = { id: 'p-1', workspace_id: 'w-1', check_job_eligibility: true };
    const workspace = { id: 'w-1', name: 'Workspace', resumeProfile: profile };
    const localPrisma = {
      workspace: { findUnique: jest.fn().mockResolvedValue(workspace), update: jest.fn().mockResolvedValue(workspace) },
      resumeProfile: {
        findUnique: jest.fn(async () => profile),
        findMany: jest.fn(async () => [profile]),
        update: jest.fn(async ({ data }) => Object.assign(profile, data)),
      },
      $transaction: jest.fn(async (action) => action(localPrisma)),
    };
    const service = new WorkspacesService(localPrisma as never, access as never, conversationCleanup as never);
    for (const enabled of [false, true]) {
      await service.update('w-1', { check_job_eligibility: enabled }, actor);
      expect(profile.check_job_eligibility).toBe(enabled);
      await expect(service.listProfiles(actor)).resolves.toMatchObject([{ check_job_eligibility: enabled }]);
      await expect(service.updateProfile('p-1', { check_job_eligibility: !enabled }, actor))
        .resolves.toMatchObject({ check_job_eligibility: !enabled });
    }
    expect(access.assertCanEdit).toHaveBeenCalledWith(actor, 'w-1', { allowArchived: true });
  });

  it.each([null, 'false', 0, 1])('rejects a non-boolean eligibility setting: %s', (value) => {
    const errors = validateSync(plainToInstance(UpdateWorkspaceDto, { check_job_eligibility: value }));
    expect(errors.some((error) => error.property === 'check_job_eligibility')).toBe(true);
  });

  it.each([false, true])('reports bidder edit access when archive state is %s', async (archived) => {
    const localPrisma = {
      workspace: { findMany: jest.fn().mockResolvedValue([{
        id: 'w-1', owner_user_id: 'bidder-1', created_by_user_id: 'admin-1',
        is_archived: archived, resumeProfile: null, _count: { applications: 1 },
      }]) },
    };
    access.visibleWorkspaceIds.mockResolvedValue(['w-1']);
    const service = new WorkspacesService(
      localPrisma as never, access as never, conversationCleanup as never,
    );

    await expect(service.findAllForUser({
      id: 'bidder-1', username: 'bidder', email: 'bidder@example.test', role: 'bidder',
    }, true)).resolves.toMatchObject([{ id: 'w-1', can_edit: !archived }]);
  });

  it('returns today applied counts grouped by workspace and submitting user', async () => {
    const localPrisma = {
      workspace: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'lucky', name: 'Lucky', owner_user_id: 'owner-1', created_by_user_id: 'admin-1',
            owner: { id: 'owner-1', username: 'Owner', email: 'owner@example.com' },
            is_archived: false, created_at: new Date(), updated_at: new Date(),
            resumeProfile: null, _count: { applications: 70 },
          },
        ]),
      },
      jobApplication: {
        groupBy: jest.fn().mockResolvedValue([
          { workspace_id: 'lucky', created_by_user_id: 'michael', _count: { _all: 20 } },
          { workspace_id: 'lucky', created_by_user_id: 'kevin', _count: { _all: 50 } },
        ]),
      },
      user: {
        findMany: jest.fn().mockResolvedValue([
          { id: 'michael', username: 'Michael' },
          { id: 'kevin', username: 'Kevin' },
        ]),
      },
    };
    access.visibleWorkspaceIds.mockResolvedValue(null);
    const service = new WorkspacesService(
      localPrisma as never, access as never, conversationCleanup as never,
    );

    await expect(service.findAllForUser({
      id: 'admin-1', username: 'admin', email: 'admin@example.com', role: 'admin',
    }, true)).resolves.toMatchObject([
      {
        id: 'lucky',
        applied_today_by_user: [
          { user_id: 'kevin', username: 'Kevin', count: 50 },
          { user_id: 'michael', username: 'Michael', count: 20 },
        ],
      },
    ]);

    expect(localPrisma.jobApplication.groupBy).toHaveBeenCalledWith(expect.objectContaining({
      by: ['workspace_id', 'created_by_user_id'],
      where: expect.objectContaining({
        workspace_id: { in: ['lucky'] },
        application_status: 'Applied',
        date: expect.any(Date),
      }),
    }));
  });

  it('does not expose bidder counts to non-admin users', async () => {
    const localPrisma = {
      workspace: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'lucky', name: 'Lucky', owner_user_id: 'bidder-1', created_by_user_id: 'admin-1',
            owner: { id: 'bidder-1', username: 'Bidder', email: 'bidder@example.com' },
            is_archived: false, created_at: new Date(), updated_at: new Date(),
            resumeProfile: null, _count: { applications: 50 },
          },
        ]),
      },
      jobApplication: { groupBy: jest.fn() },
      user: { findMany: jest.fn() },
    };
    access.visibleWorkspaceIds.mockResolvedValue(['lucky']);
    const service = new WorkspacesService(
      localPrisma as never, access as never, conversationCleanup as never,
    );

    await expect(service.findAllForUser({
      id: 'bidder-1', username: 'Bidder', email: 'bidder@example.com', role: 'bidder',
    }, false)).resolves.toMatchObject([
      { id: 'lucky', applied_today_by_user: [] },
    ]);
    expect(localPrisma.jobApplication.groupBy).not.toHaveBeenCalled();
    expect(localPrisma.user.findMany).not.toHaveBeenCalled();
  });

  it('allows bidder managers to edit export and template settings', async () => {
    const service = new WorkspacesService(prisma as never, access as never, conversationCleanup as never);
    prisma.resumeProfile.update.mockResolvedValue({ id: 'p-1' });
    prisma.resumeProfile.findUnique.mockResolvedValue({
      id: 'p-1', workspace_id: 'w-1', template: 'modern', auto_download: true,
      generate_cover_letter: true, cover_letter_template: 'classic',
    });

    await expect(service.updateProfile('p-1', {
      template: 'modern', auto_download: true,
      generate_cover_letter: true, cover_letter_template: 'classic',
    }, { id: 'u-1', username: 'bm', email: 'bm@example.com', role: 'bidder_manager' })).resolves.toMatchObject({
      template: 'modern', auto_download: true,
      generate_cover_letter: true, cover_letter_template: 'classic',
    });

    expect(access.assertCanEdit).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'u-1' }), 'w-1', { allowArchived: true },
    );
    expect(prisma.resumeProfile.update).toHaveBeenCalledWith({
      where: { id: 'p-1' },
      data: {
        template: 'modern', auto_download: true,
        generate_cover_letter: true, cover_letter_template: 'classic',
      },
    });
  });

  it('blocks bidder managers from editing personal profile data', async () => {
    const service = new WorkspacesService(prisma as never, access as never, conversationCleanup as never);

    await expect(service.updateProfile('p-1', {
      full_name: 'New Name', career_path: 'Product',
    }, { id: 'u-1', username: 'bm', email: 'bm@example.com', role: 'bidder_manager' })).rejects.toEqual(
      new ForbiddenException('Bidders and bidder managers can only edit resume export and template settings.'),
    );

    expect(prisma.resumeProfile.update).not.toHaveBeenCalled();
  });

  it('stores application autofill preferences in the resume profile', async () => {
    const service = new WorkspacesService(prisma as never, access as never, conversationCleanup as never);
    prisma.resumeProfile.update.mockResolvedValue({ id: 'p-1' });
    prisma.resumeProfile.findUnique
      .mockResolvedValueOnce({ id: 'p-1', workspace_id: 'w-1' })
      .mockResolvedValueOnce({
        id: 'p-1', workspace_id: 'w-1', name: 'Profile', country: 'United States', county: 'King',
        full_name: 'Jane Marie Doe', first_name: 'Jane', middle_name: 'Marie', last_name: 'Doe',
        gender: 'Female', hispanic_latino: 'No', ethnicity: 'Asian',
        requires_sponsorship: 'No', legally_authorized_us: 'Yes', us_work_status: 'US Citizen',
      });

    await expect(service.updateProfile('p-1', {
      first_name: 'Jane', middle_name: 'Marie', last_name: 'Doe',
      country: 'United States', county: 'King', gender: 'Female', hispanic_latino: 'No', ethnicity: 'Asian',
      requires_sponsorship: 'No', legally_authorized_us: 'Yes', us_work_status: 'US Citizen',
    }, { id: 'admin-1', username: 'admin', email: 'admin@example.com', role: 'admin' }))
      .resolves.toMatchObject({
        personal_info: {
          firstName: 'Jane', middleName: 'Marie', lastName: 'Doe',
          country: 'United States', county: 'King', gender: 'Female', hispanicLatino: 'No', ethnicity: 'Asian',
          requiresSponsorship: 'No', legallyAuthorizedUs: 'Yes', usWorkStatus: 'US Citizen',
        },
      });

    expect(prisma.resumeProfile.update).toHaveBeenCalledWith({
      where: { id: 'p-1' },
      data: {
        first_name: 'Jane', middle_name: 'Marie', last_name: 'Doe',
        country: 'United States', county: 'King', gender: 'Female', hispanic_latino: 'No', ethnicity: 'Asian',
        requires_sponsorship: 'No', legally_authorized_us: 'Yes', us_work_status: 'US Citizen',
      },
    });
  });

  it('blocks bidders from changing workspace ownership', async () => {
    const service = new WorkspacesService(prisma as never, access as never, conversationCleanup as never);
    prisma.workspace.findUnique.mockResolvedValue({
      id: 'w-1', name: 'Workspace', owner_user_id: 'u-1',
    });

    await expect(service.update('w-1', { owner_user_id: 'u-2' }, {
      id: 'u-1', username: 'bidder', email: 'bidder@example.com', role: 'bidder',
    })).rejects.toEqual(
      new ForbiddenException('Only the assigned bidder manager can choose who works on a profile'),
    );

    expect(prisma.workspace.update).not.toHaveBeenCalled();
  });

  it('blocks admins from assigning a profile directly to a bidder', async () => {
    const service = new WorkspacesService(prisma as never, access as never, conversationCleanup as never);
    prisma.workspace.findUnique.mockResolvedValue({
      id: 'workspace-1', name: 'Workspace', owner_user_id: 'manager-1',
    });

    await expect(service.update('workspace-1', { owner_user_id: 'bidder-1' }, {
      id: 'admin-1', username: 'admin', email: 'admin@example.com', role: 'admin',
    })).rejects.toEqual(
      new ForbiddenException('Only the assigned bidder manager can choose who works on a profile'),
    );
    expect(prisma.workspace.update).not.toHaveBeenCalled();
  });

  it('requires admins to create profiles under a bidder manager', async () => {
    const localPrisma = {
      user: { findUnique: jest.fn().mockResolvedValue({ id: 'bidder-1', role: 'bidder' }) },
    };
    const service = new WorkspacesService(
      localPrisma as never, access as never, conversationCleanup as never,
    );

    await expect(service.create({ name: 'Profile', owner_user_id: 'bidder-1' }, {
      id: 'admin-1', username: 'admin', email: 'admin@example.com', role: 'admin',
    })).rejects.toThrow('Admins must assign new profiles to a bidder manager');
  });

  it('lets a manager assign multiple active bidders to an allocated profile', async () => {
    const localPrisma = {
      $transaction: jest.fn(async (action) => action(localPrisma)),
      workspace: {
        findUniqueOrThrow: jest.fn().mockResolvedValue({
          id: 'workspace-1', owner_user_id: 'manager-1',
          assignments: [
            { user: { id: 'manager-1', role: 'bidder_manager' } },
            { user: { id: 'bidder-1', role: 'bidder' } },
            { user: { id: 'bidder-2', role: 'bidder' } },
          ],
        }),
        update: jest.fn().mockResolvedValue({ id: 'workspace-1', owner_user_id: 'bidder-1' }),
      },
      workspaceAssignment: {
        findMany: jest.fn().mockResolvedValue([]),
        deleteMany: jest.fn(),
        createMany: jest.fn(),
      },
      user: {
        findUnique: jest.fn().mockResolvedValue({ created_by_user_id: 'admin-1' }),
        findMany: jest.fn().mockResolvedValue([{ id: 'bidder-1' }, { id: 'bidder-2' }]),
      },
    };
    const service = new WorkspacesService(
      localPrisma as never, access as never, conversationCleanup as never,
    );
    const manager = {
      id: 'manager-1', username: 'manager', email: 'manager@example.com', role: 'bidder_manager' as const,
    };

    await expect(service.assignBidder('workspace-1', ['bidder-1', 'bidder-2'], manager))
      .resolves.toMatchObject({ owner_user_id: 'bidder-1' });
    expect(localPrisma.user.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        id: { in: ['bidder-1', 'bidder-2'] }, role: 'bidder', is_active: true, manager_user_id: manager.id,
      },
    }));
    expect(localPrisma.workspaceAssignment.createMany).toHaveBeenCalledWith(expect.objectContaining({
      data: [
        { workspace_id: 'workspace-1', user_id: 'bidder-1', assigned_by_user_id: manager.id },
        { workspace_id: 'workspace-1', user_id: 'bidder-2', assigned_by_user_id: manager.id },
      ],
      skipDuplicates: true,
    }));
  });

  it('lets a manager keep themselves assigned to work on a profile', async () => {
    const localPrisma = {
      $transaction: jest.fn(async (action) => action(localPrisma)),
      workspace: {
        findUniqueOrThrow: jest.fn().mockResolvedValue({
          id: 'workspace-1', owner_user_id: 'bidder-1',
          assignments: [{ user: { id: 'manager-1', role: 'bidder_manager' } }],
        }),
        update: jest.fn().mockResolvedValue({ id: 'workspace-1', owner_user_id: 'manager-1' }),
      },
      workspaceAssignment: {
        findMany: jest.fn().mockResolvedValue([]),
        deleteMany: jest.fn(),
        createMany: jest.fn(),
      },
      user: {
        findUnique: jest.fn().mockResolvedValue({ created_by_user_id: 'admin-1' }),
        findMany: jest.fn().mockResolvedValue([{ id: 'manager-1' }]),
      },
    };
    const service = new WorkspacesService(
      localPrisma as never, access as never, conversationCleanup as never,
    );
    const manager = {
      id: 'manager-1', username: 'manager', email: 'manager@example.com', role: 'bidder_manager' as const,
    };

    await expect(service.assignManager('workspace-1', [manager.id], manager))
      .resolves.toMatchObject({ owner_user_id: manager.id });
    expect(localPrisma.user.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ created_by_user_id: 'admin-1', role: 'bidder_manager' }),
    }));
    expect(localPrisma.workspace.update).toHaveBeenCalledWith(expect.objectContaining({
      data: { manager_user_id: manager.id, owner_user_id: manager.id },
    }));
  });

  it('returns only manager-owned profiles to the extension', async () => {
    const localPrisma = {
      resumeProfile: { findMany: jest.fn().mockResolvedValue([]) },
    };
    access.visibleWorkspaceIds.mockResolvedValue(['manager-profile', 'bidder-profile']);
    const service = new WorkspacesService(
      localPrisma as never, access as never, conversationCleanup as never,
    );
    const manager = {
      id: 'manager-1', username: 'manager', email: 'manager@example.com', role: 'bidder_manager' as const,
    };

    await service.listProfiles(manager);

    expect(localPrisma.resumeProfile.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        workspace: {
          is_archived: false,
          OR: [
            { assignments: { some: { user_id: manager.id } } },
            { owner_user_id: manager.id, manager_user_id: manager.id },
          ],
        },
      },
    }));
  });

  it('stores multiple admin-assigned managers and maintains legacy columns', async () => {
    const localPrisma = {
      $transaction: jest.fn(async (action) => action(localPrisma)),
      user: { findMany: jest.fn().mockResolvedValue([{ id: 'manager-1' }, { id: 'manager-2' }]) },
      workspaceAssignment: {
        findMany: jest.fn().mockResolvedValue([]),
        deleteMany: jest.fn(),
        createMany: jest.fn(),
      },
      workspace: { update: jest.fn().mockResolvedValue({
        id: 'workspace-1', manager_user_id: 'manager-1', owner_user_id: 'manager-1',
      }),
      findUniqueOrThrow: jest.fn().mockResolvedValue({
        id: 'workspace-1', owner_user_id: 'manager-1',
        assignments: [
          { user: { id: 'manager-1', role: 'bidder_manager' } },
          { user: { id: 'manager-2', role: 'bidder_manager' } },
        ],
      }) },
    };
    const service = new WorkspacesService(
      localPrisma as never, access as never, conversationCleanup as never,
    );
    const admin = {
      id: 'admin-1', username: 'admin', email: 'admin@example.com', role: 'admin' as const,
    };

    await service.assignManager('workspace-1', ['manager-1', 'manager-2'], admin);

    expect(localPrisma.workspace.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'workspace-1' },
      data: { manager_user_id: 'manager-1', owner_user_id: 'manager-1' },
    }));
    expect(localPrisma.workspaceAssignment.createMany).toHaveBeenCalledWith(expect.objectContaining({
      data: [
        { workspace_id: 'workspace-1', user_id: 'manager-1', assigned_by_user_id: 'admin-1' },
        { workspace_id: 'workspace-1', user_id: 'manager-2', assigned_by_user_id: 'admin-1' },
      ],
      skipDuplicates: true,
    }));
  });
});
