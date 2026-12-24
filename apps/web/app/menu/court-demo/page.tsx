import { MenuBackdrop, MenuHeader } from '../../../components/menu/menu-backdrop';
import { GameTabs } from '../../../components/game-tabs';
import { CourtReplay } from '../../../components/court-replay';
import { courtDemo } from '../../../lib/court-demo';

export default function CourtDemoPage(){
  return <MenuBackdrop><MenuHeader title="Court Viewer Demo"/>
    <main className="mx-auto max-w-6xl px-6 pb-10">
      <p className="panel-note">Bundled synthetic recording · Home 22, Away 20 after overtime. This short demonstration is not a League game or franchise result. Works offline; no save is created or advanced.</p>
      <GameTabs defaultTab="court" pbpState={{status:'empty'}} boxContent={<p>Demonstration recording: Home 22 – Away 20. No franchise box score.</p>}
        courtContent={<CourtReplay {...courtDemo} sourceLabel="Bundled synthetic demonstration recording (not a League result)"/>}/>
    </main>
  </MenuBackdrop>;
}
