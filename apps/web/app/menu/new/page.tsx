import { MenuBackdrop, MenuHeader } from '../../../components/menu/menu-backdrop';
import { NewFranchise } from '../../../components/menu/new-franchise';
import { getSetup } from '../../../lib/host';

export const metadata = { title: 'New franchise' };

export default async function NewFranchisePage() {
  const setup = await getSetup();
  return <MenuBackdrop><MenuHeader title="New franchise" />
    {setup ? <NewFranchise setup={setup} /> : <p role="alert" className="px-10 text-brick">Team setup is unavailable. Return to the main menu and try again.</p>}
  </MenuBackdrop>;
}
