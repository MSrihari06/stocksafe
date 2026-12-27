interface ProductArtProps {
  readonly sku: string;
  readonly name: string;
  readonly soldOut?: boolean;
  readonly variant?: 'card' | 'detail' | 'thumb';
}

const PALETTES = [
  'linear-gradient(135deg, #0f172a 0%, #115e59 55%, #14b8a6 100%)',
  'linear-gradient(135deg, #1e1b4b 0%, #3730a3 55%, #38bdf8 100%)',
  'linear-gradient(135deg, #3f3f46 0%, #18181b 60%, #71717a 100%)',
  'linear-gradient(135deg, #1e293b 0%, #0f766e 60%, #34d399 100%)',
];

function pickPalette(seed: string): string {
  let sum = 0;
  for (let i = 0; i < seed.length; i += 1) {
    sum += seed.charCodeAt(i);
  }
  return PALETTES[sum % PALETTES.length] ?? PALETTES[0] ?? '#0f172a';
}

function renderMotif(label: string, size: number) {
  const lower = label.toLowerCase();
  if (lower.includes('shoe') || lower.includes('runner') || lower.includes('sneaker')) {
    return (
      <svg width={size} height={size} viewBox="0 0 64 64" fill="none" aria-hidden="true">
        <path
          d="M8 42h46c2 0 4-1.8 4-4 0-3-2.2-5-5-5.5l-12-2.2-10-12.8c-1.5-2-4.2-2.2-6-.5l-4 3.5c-2.5 2.2-6.2 2.4-8.9.4L9 20l-3 18c-.3 2.1 1 4 2 4Z"
          stroke="rgba(255,255,255,0.9)"
          strokeWidth="2.8"
          strokeLinejoin="round"
        />
        <path d="M8 46h48" stroke="rgba(94,234,212,0.9)" strokeWidth="2.8" strokeLinecap="round" />
      </svg>
    );
  }
  if (lower.includes('hoodie') || lower.includes('jacket') || lower.includes('tee')) {
    return (
      <svg width={size} height={size} viewBox="0 0 64 64" fill="none" aria-hidden="true">
        <path
          d="M22 14c0 4 4.5 7 10 7s10-3 10-7l12 7 4 14-9 3v18H15V38l-9-3 4-14 12-7Z"
          stroke="rgba(255,255,255,0.9)"
          strokeWidth="2.8"
          strokeLinejoin="round"
        />
        <path
          d="M27 21v12M37 21v12"
          stroke="rgba(186,230,253,0.9)"
          strokeWidth="2.4"
          strokeLinecap="round"
        />
      </svg>
    );
  }
  if (lower.includes('cap') || lower.includes('hat')) {
    return (
      <svg width={size} height={size} viewBox="0 0 64 64" fill="none" aria-hidden="true">
        <path
          d="M12 38c0-11 9-20 20-20s20 9 20 20H12Z"
          stroke="rgba(255,255,255,0.9)"
          strokeWidth="2.8"
          strokeLinejoin="round"
        />
        <path
          d="M12 38h44c2.5 0 4 1.6 3.2 3.6-1 2.4-4 3.4-8.2 3.4H12v-7Z"
          stroke="rgba(255,255,255,0.85)"
          strokeWidth="2.8"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" fill="none" aria-hidden="true">
      <rect
        x="14"
        y="14"
        width="36"
        height="36"
        rx="10"
        stroke="rgba(255,255,255,0.9)"
        strokeWidth="2.8"
      />
      <path
        d="M24 32l6 6 12-12"
        stroke="rgba(94,234,212,0.95)"
        strokeWidth="3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function ProductArt({ sku, name, soldOut = false, variant = 'card' }: ProductArtProps) {
  const iconSize = variant === 'thumb' ? 32 : variant === 'detail' ? 108 : 74;
  const className = [
    'product-art',
    variant === 'detail' ? 'product-art-detail' : '',
    variant === 'thumb' ? 'product-art-thumb' : '',
    soldOut ? 'product-art-soldout' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div className={className} style={{ background: pickPalette(name || sku) }}>
      {renderMotif(`${sku} ${name}`, iconSize)}
      {variant !== 'thumb' && <span className="product-art-sku">{sku}</span>}
    </div>
  );
}
