import { AnalyticsService } from './analytics.service';

describe('AnalyticsService conversion', () => {
  it('counts banned applications separately from rejections while including them in totals', async () => {
    const prisma = { jobApplication: { groupBy: jest.fn()
      .mockResolvedValueOnce([
        { application_status: 'Pending', _count: { _all: 2 } },
        { application_status: 'Applied', _count: { _all: 5 } },
        { application_status: 'Rejected', _count: { _all: 3 } },
        { application_status: 'Banned', _count: { _all: 7 } },
        { application_status: 'Duplicated', _count: { _all: 1 } },
        { application_status: 'Cancelled', _count: { _all: 4 } },
      ])
      .mockResolvedValueOnce([]) } };
    const service = new AnalyticsService(prisma as never);

    await expect(service.conversion()).resolves.toMatchObject({
      total_applications: 22,
      cancelled_count: 4,
      rejected_count: 3,
      banned_count: 7,
      duplicate_rate: 1 / 22,
    });
  });

  it('returns zero banned applications when none exist', async () => {
    const prisma = { jobApplication: { groupBy: jest.fn().mockResolvedValue([]) } };
    const service = new AnalyticsService(prisma as never);

    await expect(service.conversion()).resolves.toMatchObject({
      total_applications: 0,
      rejected_count: 0,
      banned_count: 0,
      cancelled_count: 0,
    });
  });
});

describe('AnalyticsService interviews by workspace', () => {
  it('uses the editable profile name for workspace labels', async () => {
    const prisma = {
      jobApplication: {
        groupBy: jest.fn().mockResolvedValue([
          { workspace_id: 'workspace-1', _count: { _all: 3 } },
        ]),
      },
      workspace: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'workspace-1',
            name: 'Original Workspace',
            owner: { username: 'bidder' },
            resumeProfile: { name: 'Updated Profile' },
          },
        ]),
      },
    };
    const service = new AnalyticsService(prisma as never);

    await expect(service.interviewsByWorkspace()).resolves.toMatchObject([
      { workspace_id: 'workspace-1', workspace_name: 'Updated Profile', interviews: 3 },
    ]);
    expect(prisma.workspace.findMany).toHaveBeenCalledWith({
      include: {
        owner: { select: { username: true } },
        resumeProfile: { select: { name: true } },
      },
    });
  });
});

describe('AnalyticsService upcoming interviews', () => {
  it('returns only future interviews in ascending order and keeps workspace scope', async () => {
    const prisma = { jobApplication: { findMany: jest.fn().mockResolvedValue([]) } };
    const service = new AnalyticsService(prisma as never);

    await service.upcomingInterviews({ workspace_ids: ['workspace-1'] });

    expect(prisma.jobApplication.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        workspace_id: { in: ['workspace-1'] },
        interview_date: { gte: expect.any(Date) },
      }),
      orderBy: { interview_date: 'asc' },
    }));
  });
});
