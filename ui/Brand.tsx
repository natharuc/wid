import logoLight from '../brand/05-check/logo/wid-logo-light.svg';
import logoDark from '../brand/05-check/logo/wid-logo-dark.svg';
import iconLight from '../brand/05-check/icon/wid-icon-light.svg';
import iconDark from '../brand/05-check/icon/wid-icon-dark.svg';

export function Brand({ dark, compact = false }: { dark: boolean; compact?: boolean }) {
  const src = compact ? (dark ? iconDark : iconLight) : dark ? logoDark : logoLight;
  return (
    <img
      src={src}
      alt="WID"
      width={compact ? 512 : 587}
      height={compact ? 512 : 248}
      className={compact ? 'size-8' : 'h-11 w-auto'}
    />
  );
}
