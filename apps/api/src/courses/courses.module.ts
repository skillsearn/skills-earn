import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  Injectable,
  Module,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
} from '@nestjs/common';
import { PartialType } from '@nestjs/mapped-types';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsIn, IsInt, IsOptional, IsString, IsUrl, IsUUID, Matches, Max, MaxLength, Min } from 'class-validator';
import { SkipThrottle } from '@nestjs/throttler';
import { AuthUser, ClientIp, CurrentUser, Public, Roles } from '../common/auth';
import { AuditService } from '../common/audit.service';
import { SupabaseService, toHttpError, unwrap } from '../common/supabase.service';
import { toCamel } from '../common/util';

/** Statuses an admin can set directly. 'archived' is only reached through a safe delete. */
const EDITABLE_STATUSES = ['draft', 'published', 'unpublished'] as const;
type CourseStatus = (typeof EDITABLE_STATUSES)[number] | 'archived';

export class CourseDto {
  @IsString() @MaxLength(120) title: string;
  @Matches(/^[a-z0-9-]{3,80}$/) slug: string;
  @IsOptional() @IsString() @MaxLength(2000) description?: string;
  @IsOptional() @IsUrl() thumbnailUrl?: string;
  @IsOptional() @IsString() @MaxLength(60) category?: string;
  @IsOptional() @IsString() @MaxLength(60) duration?: string;
  @IsInt() @Min(1) @Max(99) minPackageLevel: number;
  @IsOptional() @IsIn(EDITABLE_STATUSES) status?: (typeof EDITABLE_STATUSES)[number];
  @IsOptional() @IsInt() sort?: number;
}
export class UpdateCourseDto extends PartialType(CourseDto) {}

export class CourseStatusDto {
  @IsIn(EDITABLE_STATUSES) status: (typeof EDITABLE_STATUSES)[number];
}

export class LessonDto {
  @IsString() @MaxLength(160) title: string;
  @IsOptional() @IsUrl() videoUrl?: string;
  @IsOptional() @IsString() @MaxLength(20000) content?: string;
  @IsOptional() @IsInt() @Min(0) durationMinutes?: number;
  @IsOptional() @IsInt() sort?: number;
  @IsOptional() @IsBoolean() isPreview?: boolean;
}
export class UpdateLessonDto extends PartialType(LessonDto) {}

export class LessonOrderDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(500) @IsUUID('all', { each: true }) ids: string[];
}

const COURSE_MAP: Record<string, string> = {
  title: 'title', slug: 'slug', description: 'description', thumbnailUrl: 'thumbnail_url', category: 'category',
  duration: 'duration', minPackageLevel: 'min_package_level', status: 'status', sort: 'sort',
};
const LESSON_MAP: Record<string, string> = {
  title: 'title', videoUrl: 'video_url', content: 'content', durationMinutes: 'duration_minutes', sort: 'sort', isPreview: 'is_preview',
};
const mapRow = (dto: object, map: Record<string, string>) =>
  Object.fromEntries(Object.entries(dto).filter(([k, v]) => map[k] && v !== undefined).map(([k, v]) => [map[k], v]));

interface LessonRow {
  id: string;
  title: string;
  video_url: string | null;
  content: string | null;
  duration_minutes: number | null;
  sort: number;
  is_preview: boolean;
}

@Injectable()
export class CoursesService {
  constructor(
    private readonly supabase: SupabaseService,
    private readonly audit: AuditService,
  ) {}

  private async userLevel(userId: string): Promise<number> {
    const { data } = await this.supabase.db
      .from('profiles')
      .select('active_package:packages!profiles_active_package_id_fkey(level)')
      .eq('id', userId)
      .single();
    return (data?.active_package as unknown as { level: number } | null)?.level ?? 0;
  }

  async catalog() {
    const rows = unwrap(
      await this.supabase.db.from('courses')
        .select('id, title, slug, description, thumbnail_url, category, duration, min_package_level, lessons(count)')
        .eq('is_published', true).order('sort'),
    );
    return toCamel(rows);
  }

  async listForUser(user: AuthUser) {
    const [level, courses, progress] = await Promise.all([
      this.userLevel(user.id),
      this.supabase.db.from('courses')
        .select('id, title, slug, description, thumbnail_url, category, duration, min_package_level, sort, lessons(id)')
        .eq('is_published', true).order('sort').then(unwrap),
      this.supabase.db.from('lesson_progress').select('lesson_id').eq('user_id', user.id).then(unwrap),
    ]);
    const done = new Set((progress as { lesson_id: string }[]).map((p) => p.lesson_id));
    return (courses as (Record<string, unknown> & { lessons: { id: string }[]; min_package_level: number })[]).map(({ lessons, ...c }) => ({
      ...toCamel<object>(c),
      lessonCount: lessons.length,
      completedCount: lessons.filter((l) => done.has(l.id)).length,
      locked: c.min_package_level > level,
    }));
  }

  async detail(user: AuthUser, slug: string) {
    const course = unwrap(
      await this.supabase.db.from('courses').select('*, lessons(*)').eq('slug', slug).eq('is_published', true).maybeSingle(),
    ) as (Record<string, unknown> & { id: string; min_package_level: number; lessons: LessonRow[] }) | null;
    if (!course) throw new NotFoundException({ code: 'COURSE_NOT_FOUND', message: 'Course not found' });
    const level = await this.userLevel(user.id);
    const locked = course.min_package_level > level;
    if (!locked) {
      await this.supabase.db.from('enrolments').upsert({ user_id: user.id, course_id: course.id }, { onConflict: 'user_id,course_id', ignoreDuplicates: true });
    }
    const progress = unwrap(await this.supabase.db.from('lesson_progress').select('lesson_id').eq('user_id', user.id)) as { lesson_id: string }[];
    const done = new Set(progress.map((p) => p.lesson_id));
    const lessons = [...course.lessons]
      .sort((a, b) => a.sort - b.sort)
      .map((l) => {
        const open = !locked || l.is_preview;
        return {
          id: l.id, title: l.title, durationMinutes: l.duration_minutes, sort: l.sort, isPreview: l.is_preview,
          locked: !open, completed: done.has(l.id),
          videoUrl: open ? l.video_url : null,
          content: open ? l.content : null,
        };
      });
    const { lessons: _omit, ...rest } = course;
    return { ...toCamel<object>(rest), locked, lessons };
  }

  async complete(user: AuthUser, lessonId: string) {
    const lesson = unwrap(
      await this.supabase.db.from('lessons').select('id, is_preview, course:courses(min_package_level)').eq('id', lessonId).maybeSingle(),
    ) as unknown as { id: string; is_preview: boolean; course: { min_package_level: number } } | null;
    if (!lesson) throw new NotFoundException({ code: 'LESSON_NOT_FOUND', message: 'Lesson not found' });
    if (!lesson.is_preview && lesson.course.min_package_level > (await this.userLevel(user.id))) {
      throw new ForbiddenException({ code: 'COURSE_LOCKED', message: 'Upgrade your package to access this lesson' });
    }
    await this.supabase.db.from('lesson_progress').upsert({ user_id: user.id, lesson_id: lessonId }, { onConflict: 'user_id,lesson_id', ignoreDuplicates: true });
    return { ok: true };
  }

  // ───────── admin ─────────
  async adminList() {
    const rows = unwrap(
      await this.supabase.db.from('courses').select('*, lessons(count), enrolments(count)').order('sort'),
    );
    return toCamel(rows);
  }

  async adminGet(id: string) {
    const row = unwrap(await this.supabase.db.from('courses').select('*, lessons(*)').eq('id', id).maybeSingle()) as
      | (Record<string, unknown> & { lessons: LessonRow[] })
      | null;
    if (!row) throw new NotFoundException({ code: 'COURSE_NOT_FOUND', message: 'Course not found' });
    row.lessons.sort((a, b) => a.sort - b.sort);
    return toCamel(row);
  }

  /** Column values that go with a status change, so published_at / archived_at stay accurate. */
  private statusPatch(status: CourseStatus | undefined, current?: { status: string; published_at: string | null }) {
    if (!status || status === current?.status) return {};
    const now = new Date().toISOString();
    return {
      status,
      archived_at: status === 'archived' ? now : null,
      ...(status === 'published' && !current?.published_at ? { published_at: now } : {}),
    };
  }

  private async getRow(id: string) {
    const row = unwrap(await this.supabase.db.from('courses').select('*').eq('id', id).maybeSingle()) as
      | (Record<string, unknown> & { id: string; title: string; status: string; published_at: string | null })
      | null;
    if (!row) throw new NotFoundException({ code: 'COURSE_NOT_FOUND', message: 'Course not found' });
    return row;
  }

  async create(dto: CourseDto, actor: AuthUser, ip: string | null) {
    const status = dto.status ?? 'draft';
    const row = unwrap(
      await this.supabase.db.from('courses').insert({ ...mapRow(dto, COURSE_MAP), ...this.statusPatch(status) }).select().single(),
    );
    await this.audit.log({ actorId: actor.id, action: 'course.create', entity: 'course', entityId: row.id, after: row, ip });
    return toCamel(row);
  }

  async update(id: string, dto: UpdateCourseDto, actor: AuthUser, ip: string | null) {
    const before = await this.getRow(id);
    if (before.status === 'archived' && dto.status === undefined) {
      throw new BadRequestException({ code: 'COURSE_ARCHIVED', message: 'Restore this course before editing it' });
    }
    const patch = { ...mapRow(dto, COURSE_MAP), ...this.statusPatch(dto.status, before) };
    const row = unwrap(await this.supabase.db.from('courses').update(patch).eq('id', id).select().single());
    const action = dto.status && dto.status !== before.status ? `course.status.${dto.status}` : 'course.update';
    await this.audit.log({ actorId: actor.id, action, entity: 'course', entityId: id, before, after: row, ip });
    return toCamel(row);
  }

  setStatus(id: string, dto: CourseStatusDto, actor: AuthUser, ip: string | null) {
    return this.update(id, { status: dto.status }, actor, ip);
  }

  /**
   * Safe deletion: a course that members have enrolled in or made progress on is archived
   * (hidden everywhere, records kept). Only a course nobody has touched is deleted for good.
   */
  async remove(id: string, actor: AuthUser, ip: string | null) {
    const before = await this.getRow(id);
    const [enrolments, progress] = await Promise.all([
      this.supabase.db.from('enrolments').select('user_id', { count: 'exact', head: true }).eq('course_id', id),
      this.supabase.db.from('lesson_progress').select('user_id, lessons!inner(course_id)', { count: 'exact', head: true }).eq('lessons.course_id', id),
    ]);
    if (enrolments.error) throw toHttpError(enrolments.error);
    if (progress.error) throw toHttpError(progress.error);
    const linked = (enrolments.count ?? 0) + (progress.count ?? 0);

    if (linked > 0) {
      if (before.status !== 'archived') {
        const row = unwrap(await this.supabase.db.from('courses').update(this.statusPatch('archived', before)).eq('id', id).select().single());
        await this.audit.log({ actorId: actor.id, action: 'course.archive', entity: 'course', entityId: id, before, after: row, ip });
      }
      return { ok: true, result: 'archived', enrolments: enrolments.count ?? 0 };
    }

    unwrap(await this.supabase.db.from('courses').delete().eq('id', id));
    await this.audit.log({ actorId: actor.id, action: 'course.delete', entity: 'course', entityId: id, before, ip });
    return { ok: true, result: 'deleted', enrolments: 0 };
  }

  /**
   * Rejects YouTube videos that cannot play on the website (deleted, or embedding switched off by the owner).
   * Only a definite answer blocks saving: if YouTube is unreachable or rate-limits us, the video is accepted.
   */
  private async assertPlayable(url: string | null | undefined) {
    const id = /^https?:\/\/(?:(?:www|m|music)\.)?(?:youtu\.be\/|youtube(?:-nocookie)?\.com\/(?:watch\?(?:.*&)?v=|shorts\/|embed\/|live\/|v\/))([\w-]{11})(?![\w-])/.exec(url?.trim() ?? '')?.[1];
    if (!id) return;
    const watch = encodeURIComponent(`https://www.youtube.com/watch?v=${id}`);
    const status = await fetch(`https://www.youtube.com/oembed?format=json&url=${watch}`, { signal: AbortSignal.timeout(5000) })
      .then((r) => r.status, () => 0);
    if (status === 401) {
      throw new BadRequestException({ code: 'VIDEO_NOT_EMBEDDABLE', message: 'This video is private or its owner does not allow it to play on other websites. Allow embedding in YouTube Studio or use another video.' });
    }
    if (status === 400 || status === 404) {
      throw new BadRequestException({ code: 'VIDEO_NOT_FOUND', message: 'This YouTube video does not exist. Check the link.' });
    }
  }

  async addLesson(courseId: string, dto: LessonDto) {
    await this.assertPlayable(dto.videoUrl);
    return toCamel(unwrap(await this.supabase.db.from('lessons').insert({ ...mapRow(dto, LESSON_MAP), course_id: courseId }).select().single()));
  }

  async updateLesson(id: string, dto: UpdateLessonDto) {
    if (dto.videoUrl) {
      const { data } = await this.supabase.db.from('lessons').select('video_url').eq('id', id).maybeSingle();
      if (data?.video_url !== dto.videoUrl) await this.assertPlayable(dto.videoUrl);
    }
    return toCamel(unwrap(await this.supabase.db.from('lessons').update(mapRow(dto, LESSON_MAP)).eq('id', id).select().single()));
  }

  /** Saves a new lesson order: position i gets sort = i + 1. Only lessons of this course are touched. */
  async reorderLessons(courseId: string, ids: string[]) {
    const current = unwrap(await this.supabase.db.from('lessons').select('id').eq('course_id', courseId)) as { id: string }[];
    const known = new Set(current.map((l) => l.id));
    if (ids.length !== known.size || new Set(ids).size !== ids.length || ids.some((x) => !known.has(x))) {
      throw new BadRequestException({ code: 'LESSON_ORDER_STALE', message: 'The video list changed. Reload the page and try again.' });
    }
    const results = await Promise.all(ids.map((lid, i) => this.supabase.db.from('lessons').update({ sort: i + 1 }).eq('id', lid).eq('course_id', courseId)));
    const failed = results.find((r) => r.error);
    if (failed?.error) throw toHttpError(failed.error);
    return { ok: true };
  }

  async removeLesson(id: string) {
    unwrap(await this.supabase.db.from('lessons').delete().eq('id', id));
    return { ok: true };
  }
}

@Controller()
export class CoursesController {
  constructor(private readonly courses: CoursesService) {}

  @Public()
  @SkipThrottle()
  @Get('courses/catalog')
  catalog() {
    return this.courses.catalog();
  }

  @Get('courses')
  list(@CurrentUser() u: AuthUser) {
    return this.courses.listForUser(u);
  }

  @Get('courses/:slug')
  detail(@CurrentUser() u: AuthUser, @Param('slug') slug: string) {
    return this.courses.detail(u, slug);
  }

  @HttpCode(200)
  @Post('courses/lessons/:id/complete')
  complete(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.courses.complete(u, id);
  }

  @Roles('admin') @Get('admin/courses')
  adminList() { return this.courses.adminList(); }

  @Roles('admin') @Get('admin/courses/:id')
  adminGet(@Param('id', ParseUUIDPipe) id: string) { return this.courses.adminGet(id); }

  @Roles('admin') @Post('admin/courses')
  create(@Body() dto: CourseDto, @CurrentUser() u: AuthUser, @ClientIp() ip: string | null) { return this.courses.create(dto, u, ip); }

  @Roles('admin') @Patch('admin/courses/:id')
  update(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateCourseDto, @CurrentUser() u: AuthUser, @ClientIp() ip: string | null) {
    return this.courses.update(id, dto, u, ip);
  }

  @Roles('admin') @Patch('admin/courses/:id/status')
  setStatus(@Param('id', ParseUUIDPipe) id: string, @Body() dto: CourseStatusDto, @CurrentUser() u: AuthUser, @ClientIp() ip: string | null) {
    return this.courses.setStatus(id, dto, u, ip);
  }

  @Roles('admin') @Delete('admin/courses/:id')
  remove(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() u: AuthUser, @ClientIp() ip: string | null) { return this.courses.remove(id, u, ip); }

  @Roles('admin') @Post('admin/courses/:id/lessons')
  addLesson(@Param('id', ParseUUIDPipe) id: string, @Body() dto: LessonDto) { return this.courses.addLesson(id, dto); }

  @Roles('admin') @Put('admin/courses/:id/lessons/order')
  reorderLessons(@Param('id', ParseUUIDPipe) id: string, @Body() dto: LessonOrderDto) { return this.courses.reorderLessons(id, dto.ids); }

  @Roles('admin') @Patch('admin/lessons/:id')
  updateLesson(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateLessonDto) { return this.courses.updateLesson(id, dto); }

  @Roles('admin') @Delete('admin/lessons/:id')
  removeLesson(@Param('id', ParseUUIDPipe) id: string) { return this.courses.removeLesson(id); }
}

@Module({ providers: [CoursesService], controllers: [CoursesController] })
export class CoursesModule {}
