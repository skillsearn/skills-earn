import { Controller, Get, Injectable, Module, Query } from '@nestjs/common';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, Max, Min } from 'class-validator';
import { AuthUser, CurrentUser } from '../common/auth';
import { SupabaseService } from '../common/supabase.service';
import { UploadsService } from '../common/uploads.service';

export class LeaderboardQuery {
  @IsIn(['daily', 'weekly', 'monthly']) period: 'daily' | 'weekly' | 'monthly' = 'daily';
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) @Max(400) offset = 0;
}

interface Board {
  period: string;
  offset: number;
  start: string;
  end: string;
  participants: number;
  entries: { rank: number; userId: string; name: string; userCode: string; avatarPath: string | null; total: number }[];
  me: { rank: number; total: number } | null;
  topDirect?: { userId: string; name: string; userCode: string; avatarPath: string | null; total: number } | null;
}

/** Earnings ranking (daily / weekly / monthly, IST). Periods roll over by themselves; offset > 0 is history. */
@Injectable()
export class LeaderboardService {
  constructor(
    private readonly supabase: SupabaseService,
    private readonly uploads: UploadsService,
  ) {}

  async get(user: AuthUser, q: LeaderboardQuery) {
    const board = await this.supabase.rpc<Board>('leaderboard', { p_period: q.period, p_offset: q.offset ?? 0, p_limit: 50, p_user: user.id });
    const td = board.topDirect;
    const urls = await this.uploads.signedUrls([...board.entries.map((e) => e.avatarPath), td?.avatarPath], 6 * 3600);
    return {
      ...board,
      entries: board.entries.map(({ avatarPath, ...e }) => ({
        ...e,
        total: Number(e.total),
        avatarUrl: avatarPath ? urls.get(avatarPath) ?? null : null,
        isMe: e.userId === user.id,
      })),
      topDirect: td
        ? { userId: td.userId, name: td.name, userCode: td.userCode, total: Number(td.total), avatarUrl: urls.get(td.avatarPath ?? '') ?? null, isMe: td.userId === user.id }
        : null,
      me: board.me ? { rank: board.me.rank, total: Number(board.me.total) } : null,
    };
  }
}

@Controller()
export class LeaderboardController {
  constructor(private readonly service: LeaderboardService) {}

  @Get('leaderboard')
  get(@CurrentUser() user: AuthUser, @Query() q: LeaderboardQuery) {
    return this.service.get(user, q);
  }
}

@Module({ providers: [LeaderboardService], controllers: [LeaderboardController] })
export class LeaderboardModule {}
