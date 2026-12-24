import { MenuBackdrop, MenuHeader } from '../../../components/menu/menu-backdrop';
import { SettingsPanel } from '../../../components/menu/settings-panel';
import { getGameSettings, getSavesAndBackups } from '../../../lib/host';

export const metadata = { title: 'Settings' };

export default async function MenuSettingsPage() {
  const [settings, saves] = await Promise.all([getGameSettings(), getSavesAndBackups()]);
  return <MenuBackdrop><MenuHeader title="Settings" /><SettingsPanel initial={settings?.game ?? null} franchise={settings?.franchise.displayName ?? null} {...saves} /></MenuBackdrop>;
}
