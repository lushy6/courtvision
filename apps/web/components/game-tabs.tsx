'use client';

import { cloneElement, isValidElement, useState, type ReactNode } from 'react';
import { CourtReplay, type CourtReplayProps } from './court-replay';
import type { PlayByPlayDto } from '@nba/server/api';
import { PlayByPlayView, type PlayByPlayState } from './play-by-play';

export interface GameTabsProps {
  boxContent: ReactNode;
  pbpState: PlayByPlayState;
  courtContent?: ReactNode;
  defaultTab?: 'box' | 'court' | 'pbp';
}

export function GameTabs({ boxContent, pbpState, courtContent, defaultTab = 'box' }: GameTabsProps) {
  const [activeTab, setActiveTab] = useState<'box' | 'court' | 'pbp'>(defaultTab);

  const tabList: ('box' | 'court' | 'pbp')[] = courtContent ? ['box', 'court', 'pbp'] : ['box', 'pbp'];

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      const idx = tabList.indexOf(activeTab);
      const next = tabList[(idx + 1) % tabList.length]!;
      setActiveTab(next);
      e.currentTarget.querySelector<HTMLButtonElement>(`#tab-${next}`)?.focus();
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      const idx = tabList.indexOf(activeTab);
      const next = tabList[(idx - 1 + tabList.length) % tabList.length]!;
      setActiveTab(next);
      e.currentTarget.querySelector<HTMLButtonElement>(`#tab-${next}`)?.focus();
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      const next = e.key === 'Home' ? tabList[0]! : tabList.at(-1)!;
      setActiveTab(next);
      e.currentTarget.querySelector<HTMLButtonElement>(`#tab-${next}`)?.focus();
    }
  };

  return (
    <div className="game-view-container">
      <div
        className="tabs game-tabs"
        role="tablist"
        aria-label="Game information tabs"
        onKeyDown={onKeyDown}
      >
        <button
          type="button"
          role="tab"
          id="tab-box"
          aria-selected={activeTab === 'box'}
          aria-controls="panel-box"
          tabIndex={activeTab === 'box' ? 0 : -1}
          className={activeTab === 'box' ? 'active' : ''}
          onClick={() => setActiveTab('box')}
        >
          Box score
        </button>
        {courtContent && (
          <button
            type="button"
            role="tab"
            id="tab-court"
            aria-selected={activeTab === 'court'}
            aria-controls="panel-court"
            tabIndex={activeTab === 'court' ? 0 : -1}
            className={activeTab === 'court' ? 'active' : ''}
            onClick={() => setActiveTab('court')}
          >
            Court viewer
          </button>
        )}
        <button
          type="button"
          role="tab"
          id="tab-pbp"
          aria-selected={activeTab === 'pbp'}
          aria-controls="panel-pbp"
          tabIndex={activeTab === 'pbp' ? 0 : -1}
          className={activeTab === 'pbp' ? 'active' : ''}
          onClick={() => setActiveTab('pbp')}
        >
          Play-by-play
        </button>
      </div>

      <div
        id="panel-box"
        role="tabpanel"
        aria-labelledby="tab-box"
        hidden={activeTab !== 'box'}
      >
        {boxContent}
      </div>

      {courtContent && (
        <div
          id="panel-court"
          role="tabpanel"
          aria-labelledby="tab-court"
          hidden={activeTab !== 'court'}
        >
          {isValidElement<CourtReplayProps>(courtContent) && courtContent.type === CourtReplay ? cloneElement(courtContent, { active: activeTab === 'court' }) : courtContent}
        </div>
      )}

      <div
        id="panel-pbp"
        role="tabpanel"
        aria-labelledby="tab-pbp"
        hidden={activeTab !== 'pbp'}
      >
        <PlayByPlayView state={pbpState} />
      </div>
    </div>
  );
}
