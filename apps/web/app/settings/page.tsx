import { MenuBackdrop } from '../../components/menu/menu-backdrop';
import { SettingsBackHeader } from '../../components/menu/settings-back';
import { SettingsPanel } from '../../components/menu/settings-panel';
import { getGameSettings, getSavesAndBackups } from '../../lib/host';

export const metadata = { title: 'Settings' };

/** In-game settings: full-window system screen (no top bar or Task Hub); Back/Esc returns to the game. */
export default async function SettingsPage() {
  const [settings, saves] = await Promise.all([getGameSettings(), getSavesAndBackups()]);
  return <MenuBackdrop><SettingsBackHeader /><SettingsPanel initial={settings?.game ?? null} franchise={settings?.franchise.displayName ?? null} {...saves} /></MenuBackdrop>;
}
