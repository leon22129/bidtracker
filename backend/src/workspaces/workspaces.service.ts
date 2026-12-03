import {
  BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { AuthUser } from '../common/decorators/current-user.decorator';
import { WorkspaceAccessService } from './workspace-access.service';
import { CreateWorkspaceDto, UpdateWorkspaceDto } from './dto/workspace.dto';
import { isAdmin } from '../common/policies/application.policy';
import { ConversationCleanupService } from '../resume/conversation-cleanup.service';
import { todayUtc } from '../common/utils/date.util';

const assignmentUserSelect = {
  id: true,
  username: true,
  email: true,
  role: true,
  manager_user_id: true,
} as const;

@Injectable()
export class WorkspacesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: WorkspaceAccessService,
    private readonly conversationCleanup: ConversationCleanupService,
  ) {}

  /** Returns only workspaces in the caller's ownership/creator scope. */
  async findAllForUser(user: AuthUser, includeArchived = false) {
    const ids = await this.access.visibleWorkspaceIds(user);

    const workspaces = await this.prisma.workspace.findMany({
      where: {
        ...(ids ? { id: { in: ids } } : {}),
        ...(includeArchived ? {} : { is_archived: false }),
      },
      include: {
        owner: { select: { id: true, username: true, email: true } },
        manager: { select: { id: true, username: true, email: true } },
        assignments: {
          include: { user: { select: assignmentUserSelect } },
          orderBy: { created_at: 'asc' },
        },
        _count: { select: { applications: true } },
        resumeProfile: true,
      },
      orderBy: { name: 'asc' },
    });

    const workspaceIds = workspaces.map((workspace) => workspace.id);
    const todayGroups = isAdmin(user.role) && workspaceIds.length
      ? await this.prisma.jobApplication.groupBy({
        by: ['workspace_id', 'created_by_user_id'],
        where: {
          workspace_id: { in: workspaceIds },
          date: todayUtc(),
          application_status: 'Applied',
        },
        _count: { _all: true },
      })
      : [];
    const submitterIds = [...new Set(todayGroups.map((group) => group.created_by_user_id))];
    const submitters = submitterIds.length
      ? await this.prisma.user.findMany({
        where: { id: { in: submitterIds } },
        select: { id: true, username: true },
      })
      : [];
    const usernameById = new Map(submitters.map((submitter) => [submitter.id, submitter.username]));

    return workspaces.map((w) => ({
      id: w.id,
      name: w.name,
      owner_user_id: w.owner_user_id,
      manager_user_id: w.manager_user_id,
      created_by_user_id: w.created_by_user_id,
      owner: w.owner,
      manager: w.manager,
      assignees: this.toAssignees(w.assignments),
      is_archived: w.is_archived,
      created_at: w.created_at,
      updated_at: w.updated_at,
      profile: w.resumeProfile ? this.toProfile(w.resumeProfile) : null,
      can_edit: (!w.is_archived || isAdmin(user.role)) && this.canEditWorkspace(user, w),
      application_count: w._count.applications,
      applied_today_by_user: todayGroups
        .filter((group) => group.workspace_id === w.id)
        .map((group) => ({
          user_id: group.created_by_user_id,
          username: usernameById.get(group.created_by_user_id) ?? 'Unknown user',
          count: group._count._all,
        }))
        .sort((a, b) => a.username.localeCompare(b.username)),
    }));
  }

  async findOne(user: AuthUser, id: string) {
    await this.access.assertCanView(user, id);
    const all = await this.findAllForUser(user, true);
    const found = all.find((w) => w.id === id);
    if (!found) throw new NotFoundException('Workspace not found');
    return found;
  }

  private canEditWorkspace(
    user: AuthUser,
    workspace: {
      owner_user_id: string;
      created_by_user_id: string | null;
      assignments?: Array<{ user_id: string }>;
    },
  ) {
    return user.role === 'super_admin'
      || (user.role === 'admin' && workspace.created_by_user_id === user.id)
      || (workspace.assignments ?? []).some((assignment) => assignment.user_id === user.id)
      || (user.role !== 'admin' && workspace.owner_user_id === user.id);
  }

  private toAssignees(assignments: Array<{ user: any }> = []) {
    return assignments
      .map((assignment) => assignment.user)
      .sort((a, b) => {
        const role = a.role.localeCompare(b.role);
        return role || a.username.localeCompare(b.username);
      });
  }

  async create(dto: CreateWorkspaceDto, user: AuthUser) {
    const owner = await this.prisma.user.findUnique({ where: { id: dto.owner_user_id } });
    if (!owner) throw new BadRequestException('Owner user does not exist');
    if (owner.role !== 'bidder_manager') {
      throw new BadRequestException('Admins must assign new profiles to a bidder manager');
    }
    if (dto.manager_user_id && dto.manager_user_id !== owner.id) {
      throw new BadRequestException('Profile owner and bidder manager must match');
    }
    const [managerUserId] = await this.validateAssignees([owner.id], 'bidder_manager', user);

    const name = dto.name.trim();
    const clash = await this.prisma.workspace.findUnique({ where: { name } });
    if (clash) throw new ConflictException('A workspace with that name already exists');

    return this.prisma.$transaction(async (tx) => {
      const workspace = await tx.workspace.create({
        data: {
          name,
          owner_user_id: dto.owner_user_id,
          manager_user_id: managerUserId,
          created_by_user_id: user.id,
        },
        include: {
          owner: { select: { id: true, username: true, email: true } },
          manager: { select: { id: true, username: true, email: true } },
        },
      });
      await tx.resumeProfile.create({ data: { workspace_id: workspace.id, name } });
      await tx.workspaceAssignment.create({
        data: { workspace_id: workspace.id, user_id: managerUserId, assigned_by_user_id: user.id },
      });
      return tx.workspace.findUniqueOrThrow({
        where: { id: workspace.id },
        include: {
          owner: { select: { id: true, username: true, email: true } },
          manager: { select: { id: true, username: true, email: true } },
          assignments: { include: { user: { select: assignmentUserSelect } } },
          resumeProfile: true,
        },
      });
    });
  }

  async update(id: string, dto: UpdateWorkspaceDto, user: AuthUser) {
    await this.access.assertCanEdit(user, id, { allowArchived: true });
    const workspace = await this.prisma.workspace.findUnique({ where: { id } });
    if (!workspace) throw new NotFoundException('Workspace not found');

    if (dto.owner_user_id !== undefined || dto.owner_user_ids !== undefined) {
      throw new ForbiddenException('Only the assigned bidder manager can choose who works on a profile');
    }
    if (dto.manager_user_id !== undefined || dto.manager_user_ids !== undefined) {
      throw new ForbiddenException('Use the manager assignment action to assign this profile');
    }
    if (!isAdmin(user.role) && dto.is_archived !== undefined) {
      throw new ForbiddenException('Only an admin can change workspace archive state');
    }

    const profileData = this.profileData(dto);
    if (dto.profile_name !== undefined || Object.keys(profileData).length) {
      this.assertCanEditProfile(user, dto);
    }

    if (dto.name && dto.name.trim() !== workspace.name) {
      const clash = await this.prisma.workspace.findUnique({ where: { name: dto.name.trim() } });
      if (clash) throw new ConflictException('A workspace with that name already exists');
    }
    return this.prisma.$transaction(async (tx) => {
      let profile = await tx.resumeProfile.findUnique({ where: { workspace_id: workspace.id } });
      if (!profile) {
        profile = await tx.resumeProfile.create({
          data: { workspace_id: workspace.id, name: `Profile for ${workspace.id}` },
        });
      }
      if (dto.profile_name !== undefined) profileData.name = dto.profile_name.trim();
      if (Object.keys(profileData).length) {
        await tx.resumeProfile.update({ where: { id: profile.id }, data: profileData });
      }
      return tx.workspace.update({
        where: { id },
        data: {
          ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
          ...(dto.is_archived !== undefined ? { is_archived: dto.is_archived } : {}),
        },
        include: {
          owner: { select: { id: true, username: true, email: true } },
          manager: { select: { id: true, username: true, email: true } },
          resumeProfile: true,
        },
      });
    });
  }

  async assignManager(id: string, managerUserIds: string[], user: AuthUser) {
    await this.access.assertCanEdit(user, id, { allowArchived: true });
    if (!managerUserIds.length) throw new BadRequestException('At least one bidder manager is required');
    const validatedManagerIds = await this.validateAssignees(managerUserIds, 'bidder_manager', user);
    return this.replaceAssignments(id, 'bidder_manager', validatedManagerIds, user);
  }

  async assignBidder(id: string, bidderUserIds: string[], user: AuthUser) {
    if (!bidderUserIds.length) throw new BadRequestException('At least one profile assignee is required');
    await this.access.assertCanEdit(user, id, { allowArchived: true });
    const validatedBidderIds = await this.validateAssignees(bidderUserIds, 'bidder', user);
    return this.replaceAssignments(id, 'bidder', validatedBidderIds, user);
  }

  private async replaceAssignments(id: string, role: 'bidder_manager' | 'bidder', userIds: string[], user: AuthUser) {
    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.workspaceAssignment.findMany({
        where: { workspace_id: id, user: { role } },
        select: { id: true },
      });
      if (existing.length) {
        await tx.workspaceAssignment.deleteMany({ where: { id: { in: existing.map((assignment) => assignment.id) } } });
      }
      if (userIds.length) {
        await tx.workspaceAssignment.createMany({
          data: userIds.map((userId) => ({
            workspace_id: id,
            user_id: userId,
            assigned_by_user_id: user.id,
          })),
          skipDuplicates: true,
        });
      }

      const workspace = await tx.workspace.findUniqueOrThrow({
        where: { id },
        include: { assignments: { include: { user: { select: { id: true, role: true } } } } },
      });
      const managerIds = workspace.assignments
        .filter((assignment) => assignment.user.role === 'bidder_manager')
        .map((assignment) => assignment.user.id);
      const bidderIds = workspace.assignments
        .filter((assignment) => assignment.user.role === 'bidder')
        .map((assignment) => assignment.user.id);
      const fallbackOwnerId = bidderIds[0] ?? managerIds[0] ?? workspace.owner_user_id;

      return tx.workspace.update({
        where: { id },
        data: {
          manager_user_id: managerIds[0] ?? null,
          owner_user_id: fallbackOwnerId,
        },
        include: {
          owner: { select: { id: true, username: true, email: true } },
          manager: { select: { id: true, username: true, email: true } },
          assignments: { include: { user: { select: assignmentUserSelect } } },
          resumeProfile: true,
        },
      });
    });
  }

  private async validateAssignees(
    userIds: string[],
    role: 'bidder_manager' | 'bidder',
    user: AuthUser,
  ): Promise<string[]> {
    const uniqueIds = [...new Set(userIds.map((id) => id.trim()).filter(Boolean))];
    if (!uniqueIds.length) return [];
    const currentUser = user.role === 'bidder_manager'
      ? await this.prisma.user.findUnique({ where: { id: user.id }, select: { created_by_user_id: true } })
      : null;
    const users = await this.prisma.user.findMany({
      where: {
        id: { in: uniqueIds },
        role,
        is_active: true,
        ...(user.role === 'admin'
          ? role === 'bidder'
            ? {
                OR: [
                  { created_by_user_id: user.id },
                  { manager: { is: { created_by_user_id: user.id } } },
                ],
              }
            : { created_by_user_id: user.id }
          : {}),
        ...(user.role === 'bidder_manager'
          ? role === 'bidder'
            ? { manager_user_id: user.id }
            : currentUser?.created_by_user_id
              ? { created_by_user_id: currentUser.created_by_user_id }
              : { id: user.id }
          : {}),
      },
      select: { id: true },
    });
    if (users.length !== uniqueIds.length) {
      throw new BadRequestException(
        role === 'bidder'
          ? 'Bidders must be active and allocated to this account'
          : 'Managers must be active bidder managers in this account',
      );
    }
    return uniqueIds;
  }

  async listProfiles(user: AuthUser) {
    const workspaceIds = await this.access.visibleWorkspaceIds(user);

    return this.prisma.resumeProfile.findMany({
      where: {
        workspace: {
          is_archived: false,
          ...(user.role === 'bidder_manager'
            ? {
              OR: [
                { assignments: { some: { user_id: user.id } } },
                { owner_user_id: user.id, manager_user_id: user.id },
              ],
            }
            : workspaceIds ? { id: { in: workspaceIds } } : {}),
        },
      },
      include: { workspace: { select: { id: true } } },
      orderBy: { name: 'asc' },
    }).then((profiles) => profiles.map((profile) => this.toProfile(profile)));
  }

  async updateProfile(profileId: string, dto: UpdateWorkspaceDto, user: AuthUser) {
    this.assertCanEditProfile(user, dto);
    const profile = await this.prisma.resumeProfile.findUnique({
      where: { id: profileId },
      select: { id: true, workspace_id: true },
    });
    if (!profile) throw new NotFoundException('Profile not found');
    await this.access.assertCanEdit(user, profile.workspace_id, { allowArchived: true });

    const data = this.profileData(dto);
    if (Object.keys(data).length) {
      await this.prisma.resumeProfile.update({ where: { id: profileId }, data });
    }
    const updated = await this.prisma.resumeProfile.findUnique({ where: { id: profileId } });
    return this.toProfile(updated);
  }

  private assertCanEditProfile(user: AuthUser, dto: UpdateWorkspaceDto = {}): void {
    if (user.role !== 'bidder' && user.role !== 'bidder_manager') return;

    const data = this.profileData(dto);
    if (dto.profile_name !== undefined) data.name = dto.profile_name;

    const forbidden = Object.keys(data).filter((key) => ![
      'template',
      'save_in_folder',
      'auto_download',
      'download_jd_with_pdf',
      'use_company_name',
      'generate_cover_letter',
      'cover_letter_template',
    ].includes(key));

    if (forbidden.length) {
      throw new ForbiddenException('Bidders and bidder managers can only edit resume export and template settings.');
    }
  }

  async profileForWorkspace(user: AuthUser, workspaceId: string) {
    await this.access.assertCanView(user, workspaceId);
    const workspace = await this.prisma.workspace.findUnique({ where: { id: workspaceId } });
    if (!workspace) throw new NotFoundException('Workspace not found');
    return this.toProfile(await this.ensureProfile(workspace));
  }

  async ensureProfile(workspace: { id: string; name?: string }) {
    return this.prisma.resumeProfile.upsert({
      where: { workspace_id: workspace.id },
      update: {},
      create: {
        workspace_id: workspace.id,
        name: workspace.name || `Profile for ${workspace.id}`,
      },
    });
  }

  private profileData(dto: UpdateWorkspaceDto): Record<string, unknown> {
    const data: Record<string, unknown> = {};
    for (const [dtoKey, dbKey] of [
      ['career_path', 'career_path'], ['full_name', 'full_name'],
      ['first_name', 'first_name'], ['middle_name', 'middle_name'], ['last_name', 'last_name'],
      ['title', 'title'],
      ['email', 'email'], ['phone', 'phone'], ['location', 'location'], ['country', 'country'],
      ['address1', 'address1'], ['city', 'city'], ['county', 'county'], ['state', 'state'], ['zip', 'zip'],
      ['linkedin', 'linkedin'], ['gender', 'gender'], ['hispanic_latino', 'hispanic_latino'],
      ['ethnicity', 'ethnicity'],
      ['requires_sponsorship', 'requires_sponsorship'], ['legally_authorized_us', 'legally_authorized_us'],
      ['us_work_status', 'us_work_status'],
      ['update_headline', 'update_headline'], ['use_generated_role_titles', 'use_generated_role_titles'],
      ['check_job_eligibility', 'check_job_eligibility'],
      ['template', 'template'], ['save_in_folder', 'save_in_folder'], ['auto_download', 'auto_download'],
      ['download_jd_with_pdf', 'download_jd_with_pdf'], ['use_company_name', 'use_company_name'],
      ['generate_cover_letter', 'generate_cover_letter'], ['cover_letter_template', 'cover_letter_template'],
    ]) {
      if (dto[dtoKey as keyof UpdateWorkspaceDto] !== undefined) data[dbKey] = dto[dtoKey as keyof UpdateWorkspaceDto];
    }
    if (dto.education !== undefined) data.education_json = JSON.stringify(dto.education);
    if (dto.certifications !== undefined) data.certifications_json = JSON.stringify(dto.certifications);
    return data;
  }

  private toProfile(profile: any) {
    const parse = (value: string) => {
      try { return JSON.parse(value); } catch { return []; }
    };
    const fullNameParts = String(profile.full_name || '').trim().split(/\s+/).filter(Boolean);
    const fallbackFirstName = fullNameParts[0] || '';
    const fallbackMiddleName = fullNameParts.length > 2 ? fullNameParts.slice(1, -1).join(' ') : '';
    const fallbackLastName = fullNameParts.length > 1 ? fullNameParts.at(-1) || '' : '';
    return {
      id: profile.id,
      workspace_id: profile.workspace_id,
      name: profile.name,
      career_path: profile.career_path,
      personal_info: {
        fullName: profile.full_name,
        firstName: profile.first_name || fallbackFirstName,
        middleName: profile.middle_name || fallbackMiddleName,
        lastName: profile.last_name || fallbackLastName,
        title: profile.title, email: profile.email,
        phone: profile.phone, location: profile.location, country: profile.country,
        address1: profile.address1, city: profile.city, county: profile.county,
        state: profile.state, zip: profile.zip,
        linkedin: profile.linkedin, gender: profile.gender,
        hispanicLatino: profile.hispanic_latino, ethnicity: profile.ethnicity,
        requiresSponsorship: profile.requires_sponsorship,
        legallyAuthorizedUs: profile.legally_authorized_us,
        usWorkStatus: profile.us_work_status,
      },
      update_headline: profile.update_headline,
      use_generated_role_titles: profile.use_generated_role_titles,
      check_job_eligibility: profile.check_job_eligibility !== false,
      template: profile.template,
      save_in_folder: profile.save_in_folder,
      auto_download: profile.auto_download,
      download_jd_with_pdf: profile.download_jd_with_pdf,
      use_company_name: profile.use_company_name,
      generate_cover_letter: profile.generate_cover_letter,
      cover_letter_template: profile.cover_letter_template,
      education: parse(profile.education_json),
      certifications: parse(profile.certifications_json),
    };
  }

  /** Cascades to applications, the resume profile, and conversations. Admin-only, irreversible. */
  async remove(id: string, user: AuthUser) {
    await this.access.assertCanEdit(user, id, { allowArchived: true });
    const workspace = await this.prisma.workspace.findUnique({
      where: { id },
      include: { _count: { select: { applications: true } } },
    });
    if (!workspace) throw new NotFoundException('Workspace not found');

    await this.conversationCleanup.deleteForWorkspaceOrThrow(id);
    await this.prisma.workspace.delete({ where: { id } });
    return { success: true, deleted_applications: workspace._count.applications };
  }

}
