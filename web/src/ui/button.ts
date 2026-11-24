/**
 * The button's classes, shared by UiButton and UiMenu's trigger so the look
 * is defined here and in ui.css only (ADR-0032).
 */
export type ButtonVariant = 'default' | 'primary' | 'ghost' | 'danger' | 'danger-solid';
export type ButtonSize = 'md' | 'sm';

const VARIANT: Record<ButtonVariant, string[]> = {
  default: [],
  primary: ['primary'],
  ghost: ['ghost'],
  danger: ['danger'],
  'danger-solid': ['danger', 'solid'],
};

export function buttonClass(variant: ButtonVariant = 'default', size: ButtonSize = 'md'): string[] {
  return ['btn', ...VARIANT[variant], ...(size === 'sm' ? ['sm'] : [])];
}
