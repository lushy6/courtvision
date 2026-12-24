import { label } from './format';

export const optionLabel = (option: string | undefined): string => {
  if (!option || option === 'NONE') return '—';
  if (option === 'PLAYER') return 'PO';
  if (option === 'TEAM' || option === 'ROOKIE_TEAM_OPTION') return 'TO';
  return option === 'ETO' ? 'ETO' : label(option);
};

export const guaranteeLabel = (guarantee: string | undefined): string => {
  if (!guarantee || guarantee === 'FULL') return '';
  if (guarantee === 'NONE') return 'NG';
  return guarantee === 'PARTIAL' ? 'PG' : label(guarantee);
};
