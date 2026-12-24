import type { ShotZone } from '@nba/engine';
import type { PlayEvent } from '@nba/engine';

export interface CourtViewerProps {
  homeName: string;
  awayName: string;
  homeScore: number;
  awayScore: number;
  period: number;
  clockDs: number;
  shotClockDs: number;
  possessionTeamId: string;
  homeTeamId: string;
  awayTeamId: string;
  lastShot?: {
    teamId: string;
    shooterName: string;
    zone: ShotZone;
    made: boolean;
    points: number;
  } | null | undefined;
  lastEvent?: PlayEvent | null | undefined;
}

export function formatClock(clockDs: number): string {
  const totalSeconds = Math.max(0, Math.floor(clockDs / 10));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${seconds.toString().padStart(2, '0')}`;
}

export function formatShotClock(shotClockDs: number): string {
  const secs = Math.max(0, shotClockDs / 10);
  return secs.toFixed(1);
}

export function CourtViewer({
  homeName,
  awayName,
  homeScore,
  awayScore,
  period,
  clockDs,
  shotClockDs,
  possessionTeamId,
  homeTeamId,
  awayTeamId,
  lastShot,
  lastEvent,
}: CourtViewerProps) {
  const isHomePossession = possessionTeamId === homeTeamId;
  const isAwayPossession = possessionTeamId === awayTeamId;

  const activeZone = lastShot?.zone;
  const shotMade = lastShot?.made;

  const getZoneClass = (zone: ShotZone) => {
    if (activeZone !== zone) return 'court-zone';
    return shotMade ? 'court-zone court-zone-active-made' : 'court-zone court-zone-active-miss';
  };

  const periodLabel = period <= 4 ? `Q${period}` : `OT${period - 4}`;

  return (
    <div className="court-viewer-card solid-surfaces" aria-label="2D Court and Game Status">
      {/* Live scoreboard banner */}
      <div className="court-scoreboard" role="region" aria-label="Live Scoreboard">
        <div className={`scoreboard-side ${isAwayPossession ? 'has-possession' : ''}`}>
          <span className="team-abbr">{awayTeamId}</span>
          <span className="team-name">{awayName}</span>
          <span className="team-score" data-testid="away-score">{awayScore}</span>
          {isAwayPossession && <span className="possession-badge" aria-label="Possession">◀ POSS</span>}
        </div>

        <div className="scoreboard-center">
          <div className="game-clock" aria-label="Game clock">
            <span className="clock-time">{formatClock(clockDs)}</span>
            <span className="period-badge">{periodLabel}</span>
          </div>
          <div className="shot-clock" aria-label="Shot clock">
            <span className="shot-clock-label">SHOT</span>
            <span className="shot-clock-value">{formatShotClock(shotClockDs)}</span>
          </div>
        </div>

        <div className={`scoreboard-side ${isHomePossession ? 'has-possession' : ''}`}>
          {isHomePossession && <span className="possession-badge" aria-label="Possession">POSS ▶</span>}
          <span className="team-score" data-testid="home-score">{homeScore}</span>
          <span className="team-name">{homeName}</span>
          <span className="team-abbr">{homeTeamId}</span>
        </div>
      </div>

      {/* Last shot result banner if available */}
      {lastShot && (
        <div
          className={`court-shot-callout ${lastShot.made ? 'shot-made' : 'shot-missed'}`}
          role="status"
          aria-live="polite"
        >
          <span className="shot-badge">{lastShot.made ? `MADE (${lastShot.points} PTS)` : 'MISSED'}</span>
          <span className="shot-desc">
            <strong>{lastShot.shooterName}</strong> from <strong>{lastShot.zone}</strong>
          </span>
        </div>
      )}

      {/* 2D Court SVG (Half-Court diagram showing discrete engine zones) */}
      <div className="court-svg-wrapper">
        <svg
          viewBox="0 0 500 470"
          className="court-svg"
          role="img"
          aria-label={`2D basketball court showing discrete zones. Active zone: ${activeZone ?? 'none'}`}
        >
          <defs>
            {/* Pattern for court floor */}
            <linearGradient id="courtWood" x1="0%" y1="0%" x2="0%" y2="100%">
              <stop offset="0%" stopColor="#141417" />
              <stop offset="100%" stopColor="#1a1a1f" />
            </linearGradient>
          </defs>

          {/* League half court at 10 units per foot: 50ft wide, 47ft deep, baseline at y=0, hoop centre (250, 52.5). */}
          <rect x="0" y="0" width="500" height="470" fill="url(#courtWood)" />

          {/* ZONE: THREE (everything beyond the arc and the corners) */}
          <rect x="0" y="0" width="500" height="470" className={getZoneClass('THREE')} data-testid="zone-three" aria-label="Three Point Zone" />

          {/* ZONE: MID (inside the 3PT line: 22ft corners, 23.75ft arc) */}
          <path d="M 30,0 L 30,142 A 237.5,237.5 0 0,0 470,142 L 470,0 Z" className={getZoneClass('MID')} data-testid="zone-mid" aria-label="Mid-range Zone" />

          {/* ZONE: PAINT (16ft lane, free-throw line 19ft from the baseline) */}
          <rect x="170" y="0" width="160" height="190" className={getZoneClass('PAINT')} data-testid="zone-paint" aria-label="Paint Zone" />

          {/* ZONE: RIM (4ft restricted area around the hoop) */}
          <path d="M 210,40 L 210,52.5 A 40,40 0 0,0 290,52.5 L 290,40 Z" className={getZoneClass('RIM')} data-testid="zone-rim" aria-label="Rim Zone" />

          {/* Free-throw circle: solid outside the lane, dashed inside it */}
          <path d="M 190,190 A 60,60 0 0,0 310,190" fill="none" stroke="#4a4a52" strokeWidth="2" />
          <path d="M 190,190 A 60,60 0 0,1 310,190" fill="none" stroke="#4a4a52" strokeWidth="2" strokeDasharray="6 6" />

          {/* Backboard, hoop and half-court circle */}
          <line x1="220" y1="40" x2="280" y2="40" stroke="#ededed" strokeWidth="3" />
          <line x1="250" y1="40" x2="250" y2="45" stroke="#8a8a90" strokeWidth="2" />
          <circle cx="250" cy="52.5" r="7.5" fill="none" stroke="#c08a63" strokeWidth="2.5" />
          <path d="M 190,470 A 60,60 0 0,1 310,470" fill="none" stroke="#4a4a52" strokeWidth="2" />
          <rect x="1.5" y="1.5" width="497" height="467" fill="none" stroke="#3a3a40" strokeWidth="3" />
        </svg>
      </div>

      {/* Mandatory approximation label */}
      <p className="court-note" role="note">
        Zone representation (discrete engine zones: Rim, Paint, Mid-range, Three; locations are zone approximations)
      </p>

      {/* Last play description */}
      {lastEvent && (
        <div className="court-last-event">
          <span className="last-event-clock">{formatClock(lastEvent.clockDs)}</span>
          <span className="last-event-desc">{lastEvent.description}</span>
        </div>
      )}
    </div>
  );
}
