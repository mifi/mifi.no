import pageStyles from '../pages/index.module.css';
import styles from './Verold.module.css';

const url = 'https://verold.app/';

// Verold's mark: ᚢ, the rune for v, in the ring of the world. Drawn on as it appears (see Verold.module.css).
function VeroldMark({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" fill="none" stroke="#d9b26a" role="img" aria-label="Verold">
      <circle className={styles['ring']} cx="32" cy="32" r="27" strokeWidth="2.5" transform="rotate(-90 32 32)" pathLength={1} />
      <path className={styles['rune']} d="M22 57 V13 L42 29 V57" strokeWidth="5.5" pathLength={1} />
    </svg>
  );
}

export default function Verold() {
  return (
    <section className={styles['section']}>
      <a href={url} target="_blank" rel="noopener noreferrer" className={styles['badge']}>
        <VeroldMark size={64} />
      </a>

      <div className={styles['title']}>
        <a href={url} target="_blank" rel="noopener noreferrer" className={pageStyles['appTitle']}>Verold</a>
      </div>

      <p className={styles['tagline']}>If GTA, Flight Simulator and Google Maps had a baby</p>
      <p className={styles['description']}>The open world simulator where you can explore the whole planet</p>
      <div className={styles['limits']}>without limits</div>

      <a href={url} target="_blank" rel="noopener noreferrer" className={styles['play']}>Play now</a>
    </section>
  );
}
