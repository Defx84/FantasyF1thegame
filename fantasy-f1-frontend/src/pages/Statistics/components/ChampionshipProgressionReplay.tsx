import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  fetchChampionshipProgression,
  ChampionshipProgression,
} from '../../../services/statisticsService';

interface ChampionshipProgressionReplayProps {
  leagueId?: string;
  glassShade?: string;
}

type ChampionshipPlayer = {
  userId: string;
  username: string;
  cumulativePoints: number[];
};

const PLAYER_COLORS = [
  '#EF4444',
  '#3B82F6',
  '#10B981',
  '#F59E0B',
  '#8B5CF6',
  '#EC4899',
  '#06B6D4',
  '#84CC16',
  '#F97316',
  '#6366F1',
  '#14B8A6',
  '#F43F5E',
  '#A855F7',
  '#22C55E',
  '#EAB308',
];

const CHART_HEIGHT = 400;
const MS_PER_ROUND = 900;

const ChampionshipProgressionReplay: React.FC<ChampionshipProgressionReplayProps> = ({
  leagueId,
  glassShade = 'bg-white/20',
}) => {
  const [data, setData] = useState<ChampionshipProgression | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [championshipType, setChampionshipType] = useState<'driver' | 'team'>('driver');
  const [playing, setPlaying] = useState(false);
  const [progress, setProgress] = useState(0);
  const [hoveredUserId, setHoveredUserId] = useState<string | null>(null);
  const [width, setWidth] = useState(0);

  const progressRef = useRef(0);
  const chartRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const loadData = async () => {
      if (!leagueId) return;
      try {
        setLoading(true);
        setError(null);
        const progressionData = await fetchChampionshipProgression(leagueId);
        setData(progressionData);
      } catch (err) {
        setError('Failed to load championship progression');
        console.error('Error loading championship replay:', err);
      } finally {
        setLoading(false);
      }
    };
    loadData();
  }, [leagueId]);

  const players: ChampionshipPlayer[] = useMemo(() => {
    if (!data) return [];
    return championshipType === 'driver' ? data.driverChampionship : data.teamChampionship;
  }, [data, championshipType]);

  const rounds = data?.rounds ?? [];
  const lastIndex = Math.max(0, rounds.length - 1);

  useEffect(() => {
    progressRef.current = 0;
    setProgress(0);
    setPlaying(false);
    setHoveredUserId(null);
  }, [championshipType, data]);

  useEffect(() => {
    const el = chartRef.current;
    if (!el) return;
    const update = () => setWidth(el.clientWidth);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, [loading, error, data, players.length]);

  useEffect(() => {
    if (!playing || rounds.length < 2) return;

    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduceMotion) {
      const id = window.setInterval(() => {
        const next = Math.min(lastIndex, Math.floor(progressRef.current) + 1);
        progressRef.current = next;
        setProgress(next);
        if (next >= lastIndex) setPlaying(false);
      }, MS_PER_ROUND);
      return () => window.clearInterval(id);
    }

    let frame = 0;
    let lastTime = performance.now();
    const tick = (now: number) => {
      const delta = now - lastTime;
      lastTime = now;
      const next = Math.min(lastIndex, progressRef.current + delta / MS_PER_ROUND);
      progressRef.current = next;
      setProgress(next);
      if (next >= lastIndex) {
        setPlaying(false);
        return;
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playing, lastIndex, rounds.length]);

  const setPlayhead = (value: number) => {
    const next = Math.max(0, Math.min(lastIndex, value));
    progressRef.current = next;
    setProgress(next);
  };

  const handlePlay = () => {
    if (rounds.length < 2) return;
    if (progressRef.current >= lastIndex - 0.001) {
      setPlayhead(0);
    }
    setPlaying(true);
  };

  const yDomain = useMemo(() => {
    let min = 0;
    let max = 0;
    players.forEach((player) => {
      player.cumulativePoints?.forEach((value) => {
        min = Math.min(min, value);
        max = Math.max(max, value);
      });
    });
    if (max === min) max = min + 10;
    const pad = (max - min) * 0.08;
    return { min, max: max + pad };
  }, [players]);

  const layout = useMemo(() => {
    const manyRounds = rounds.length > 14;
    const margin = { top: 28, right: 16, bottom: manyRounds ? 52 : 36, left: 48 };
    const innerW = Math.max(1, width - margin.left - margin.right);
    const innerH = CHART_HEIGHT - margin.top - margin.bottom;
    const xOf = (index: number) => {
      if (rounds.length <= 1) return margin.left + innerW / 2;
      return margin.left + (index / (rounds.length - 1)) * innerW;
    };
    const yOf = (value: number) => {
      const span = yDomain.max - yDomain.min || 1;
      return margin.top + innerH - ((value - yDomain.min) / span) * innerH;
    };
    return { margin, innerW, innerH, xOf, yOf, manyRounds };
  }, [width, rounds.length, yDomain]);

  const standings = useMemo(() => {
    return players
      .map((player, index) => ({
        player,
        index,
        color: PLAYER_COLORS[index % PLAYER_COLORS.length],
        points: valueAt(player.cumulativePoints, progress),
      }))
      .sort((a, b) => b.points - a.points);
  }, [players, progress]);

  if (!leagueId) return null;

  if (loading) {
    return (
      <div className={`mt-8 p-6 rounded-lg shadow ${glassShade} backdrop-blur-md border border-white/20`}>
        <div className="h-64 flex items-center justify-center">
          <div className="animate-pulse text-white">Loading championship replay...</div>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className={`mt-8 p-4 rounded-lg text-red-600 ${glassShade} backdrop-blur-md border border-white/20`}>
        {error}
      </div>
    );
  }

  if (!data || rounds.length === 0 || players.length === 0) {
    return (
      <div className={`mt-8 p-4 rounded-lg text-white ${glassShade} backdrop-blur-md border border-white/20`}>
        No championship data available yet.
      </div>
    );
  }

  const reachedIndex = Math.min(lastIndex, Math.floor(progress));
  const nextIndex = Math.min(lastIndex, reachedIndex + 1);
  const betweenRounds = progress - reachedIndex > 0.02 && reachedIndex < lastIndex;
  const roundLabel = betweenRounds
    ? `Round ${rounds[reachedIndex]} → ${rounds[nextIndex]}`
    : `Round ${rounds[Math.min(lastIndex, Math.round(progress))]}`;

  const yTicks = Array.from({ length: 5 }, (_, tick) => {
    const value = yDomain.min + ((yDomain.max - yDomain.min) * tick) / 4;
    return value;
  });

  return (
    <div className={`mt-8 p-6 rounded-lg shadow ${glassShade} backdrop-blur-md border border-white/20`}>
      <div className="flex flex-col gap-4 mb-6">
        <div className="flex flex-col sm:flex-row justify-between items-center gap-3">
          <div className="text-center sm:text-left">
            <h2 className="text-2xl font-bold text-white">Championship Replay</h2>
            <p className="text-sm text-white/70">{roundLabel}</p>
          </div>
          <div className="inline-flex rounded-full bg-white/10 p-1 border border-white/20">
            <button
              type="button"
              className={`px-4 py-2 rounded-full font-semibold focus:outline-none transition-colors duration-200 text-sm ${
                championshipType === 'driver'
                  ? 'bg-red-600 text-white shadow border border-red-700'
                  : 'bg-transparent text-red-600 hover:bg-red-100/20 border border-transparent'
              }`}
              onClick={() => setChampionshipType('driver')}
            >
              Driver
            </button>
            <button
              type="button"
              className={`px-4 py-2 rounded-full font-semibold focus:outline-none transition-colors duration-200 text-sm ${
                championshipType === 'team'
                  ? 'bg-red-600 text-white shadow border border-red-700'
                  : 'bg-transparent text-red-600 hover:bg-red-100/20 border border-transparent'
              }`}
              onClick={() => setChampionshipType('team')}
            >
              Team
            </button>
          </div>
        </div>

        <div className="flex flex-col sm:flex-row items-center gap-3">
          <div className="inline-flex rounded-full bg-white/10 p-1 border border-white/20">
            {playing ? (
              <button
                type="button"
                className="px-4 py-2 rounded-full text-sm font-semibold text-white bg-red-600 border border-red-700"
                onClick={() => setPlaying(false)}
              >
                Pause
              </button>
            ) : (
              <button
                type="button"
                className="px-4 py-2 rounded-full text-sm font-semibold text-white bg-red-600 border border-red-700 disabled:opacity-40"
                onClick={handlePlay}
                disabled={rounds.length < 2}
              >
                {progress >= lastIndex - 0.001 ? 'Replay' : 'Play'}
              </button>
            )}
            <button
              type="button"
              className="px-4 py-2 rounded-full text-sm font-semibold text-white/80 hover:bg-white/10"
              onClick={() => {
                setPlaying(false);
                setPlayhead(0);
              }}
            >
              Restart
            </button>
          </div>
          <label className="flex-1 w-full flex items-center gap-3 text-xs text-white/70">
            <span>R{rounds[0]}</span>
            <input
              type="range"
              min={0}
              max={lastIndex}
              step={0.01}
              value={progress}
              aria-label="Championship round"
              aria-valuetext={roundLabel}
              className="w-full accent-red-600"
              onChange={(event) => {
                setPlaying(false);
                setPlayhead(Number(event.target.value));
              }}
            />
            <span>R{rounds[lastIndex]}</span>
          </label>
        </div>
      </div>

      <div ref={chartRef} className="w-full">
        {width > 0 && (
          <svg
            width="100%"
            height={CHART_HEIGHT}
            viewBox={`0 0 ${width} ${CHART_HEIGHT}`}
            role="img"
            aria-label={`Championship replay, ${roundLabel}`}
          >
            {yTicks.map((tick) => {
              const y = layout.yOf(tick);
              return (
                <g key={tick}>
                  <line
                    x1={layout.margin.left}
                    x2={layout.margin.left + layout.innerW}
                    y1={y}
                    y2={y}
                    stroke="rgba(255,255,255,0.1)"
                    strokeDasharray="3 3"
                  />
                  <text
                    x={layout.margin.left - 8}
                    y={y + 4}
                    textAnchor="end"
                    fill="rgba(255,255,255,0.7)"
                    fontSize="11"
                  >
                    {Math.round(tick)}
                  </text>
                </g>
              );
            })}

            {rounds.map((round, index) => (
              <text
                key={round}
                x={layout.xOf(index)}
                y={CHART_HEIGHT - (layout.manyRounds ? 16 : 10)}
                textAnchor="middle"
                fill="rgba(255,255,255,0.7)"
                fontSize="11"
                transform={
                  layout.manyRounds
                    ? `rotate(-40 ${layout.xOf(index)} ${CHART_HEIGHT - 16})`
                    : undefined
                }
              >
                {round}
              </text>
            ))}

            <line
              x1={layout.xOf(progress)}
              x2={layout.xOf(progress)}
              y1={layout.margin.top}
              y2={layout.margin.top + layout.innerH}
              stroke="rgba(255,255,255,0.45)"
              strokeDasharray="4 4"
            />

            {players.map((player, index) => {
              const color = PLAYER_COLORS[index % PLAYER_COLORS.length];
              const coords = seriesAt(player.cumulativePoints, progress);
              if (coords.length === 0) return null;
              const dimmed = hoveredUserId !== null && hoveredUserId !== player.userId;
              const path = coords
                .map((point, pointIndex) => {
                  const command = pointIndex === 0 ? 'M' : 'L';
                  return `${command} ${layout.xOf(point.index)} ${layout.yOf(point.value)}`;
                })
                .join(' ');
              const tip = coords[coords.length - 1];
              return (
                <g key={player.userId || index} opacity={dimmed ? 0.2 : 1}>
                  <path
                    d={path}
                    fill="none"
                    stroke={color}
                    strokeWidth={hoveredUserId === player.userId ? 3.5 : 2.5}
                    strokeLinejoin="round"
                    strokeLinecap="round"
                  />
                  {coords.map((point) => (
                    <circle
                      key={`${player.userId}-${point.index}`}
                      cx={layout.xOf(point.index)}
                      cy={layout.yOf(point.value)}
                      r={point.index === tip.index ? 4 : 2.5}
                      fill={color}
                    />
                  ))}
                </g>
              );
            })}
          </svg>
        )}
      </div>

      <div className="flex flex-wrap gap-x-4 gap-y-2 pt-2">
        {standings.map(({ player, color, points, index }) => (
          <button
            key={player.userId || index}
            type="button"
            className="flex items-center gap-2 text-sm text-white/80 bg-transparent border-0 p-0 cursor-pointer"
            onMouseEnter={() => setHoveredUserId(player.userId)}
            onMouseLeave={() => setHoveredUserId(null)}
            onFocus={() => setHoveredUserId(player.userId)}
            onBlur={() => setHoveredUserId(null)}
          >
            <span className="inline-block w-4 h-0.5 rounded" style={{ backgroundColor: color }} />
            <span>{player.username || `Player ${index + 1}`}</span>
            <span className="text-white/60">{Math.round(points)} pts</span>
          </button>
        ))}
      </div>
    </div>
  );
};

function valueAt(points: number[] | undefined, progress: number): number {
  if (!points || points.length === 0) return 0;
  const last = points.length - 1;
  const t = Math.max(0, Math.min(last, progress));
  const index = Math.floor(t);
  const fraction = t - index;
  const current = points[index] ?? 0;
  if (index >= last) return points[last] ?? 0;
  const next = points[index + 1] ?? current;
  return current + (next - current) * fraction;
}

function seriesAt(points: number[] | undefined, progress: number): Array<{ index: number; value: number }> {
  if (!points || points.length === 0) return [];
  const last = points.length - 1;
  const t = Math.max(0, Math.min(last, progress));
  const index = Math.floor(t);
  const coords: Array<{ index: number; value: number }> = [];
  for (let i = 0; i <= index; i += 1) {
    coords.push({ index: i, value: points[i] ?? 0 });
  }
  if (t > index && index < last) {
    coords.push({ index: t, value: valueAt(points, t) });
  }
  return coords;
}

export default ChampionshipProgressionReplay;
