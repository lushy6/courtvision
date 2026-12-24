import { MenuBackdrop, MenuHeader } from '../../../components/menu/menu-backdrop';
import { SaveManager } from '../../../components/menu/save-manager';
import { getSaves } from '../../../lib/host';

export const metadata = { title: 'Load franchise' };

export default async function LoadPage() {
  const saves = await getSaves();
  return <MenuBackdrop><MenuHeader title="Load franchise" />{saves ? <SaveManager saves={saves} /> : <p role="alert" className="px-10 text-brick">Franchises are unavailable. Return to the main menu and try again.</p>}</MenuBackdrop>;
}
