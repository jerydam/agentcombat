/**
 * The fighters. Each id is a skin in backend/app/market/catalog.py and has
 * a card in /avatars and an animated body in /fighters. Both images are made
 * from one art sheet by scripts/build_fighters.py.
 */

export interface AvatarDef {
  src: string;
  name: string;
  role: string;
  /** used for this fighter's punches, trails and energy */
  color: string;
}

const fighter = (id: string, name: string, role: string, color: string): [string, AvatarDef] =>
  [id, { src: `/avatars/${id}.webp`, name, role, color }];

export const AVATARS: Record<string, AvatarDef> = Object.fromEntries([
  fighter('av_voltex', 'Voltex', 'Speedster', '#38bdf8'),
  fighter('av_titan', 'Titan', 'Tank', '#ffa62b'),
  fighter('av_kensei', 'Kensei', 'Duelist', '#2f8dff'),
  fighter('av_toxin', 'Toxin', 'Debuffer', '#a3f01c'),
  fighter('av_rageon', 'Rageon', 'Bruiser', '#ff3b2e'),
  fighter('av_orion', 'Orion', 'Sniper', '#3ec6ff'),
  fighter('av_nyx', 'Nyx', 'Assassin', '#9cf01e'),
  fighter('av_frostblade', 'Frostblade', 'Control', '#7cc8ff'),
  fighter('av_nexus', 'Nexus', 'Strategist', '#a855f7'),
  fighter('av_vixen', 'Vixen', 'Enchanter', '#c05cff'),
  fighter('av_zenith', 'Zenith', 'Balanced fighter', '#ffb020'),
  fighter('av_seraph', 'Seraph', 'Support', '#ffd24a'),
]);

/** Agents with nothing equipped fight in an unpainted Voltex frame. */
export const DEFAULT_FIGHTER = 'av_voltex';

/** Who the house sends out, by personality: aggressive, defensive, tactical. */
export const HOUSE_FIGHTERS = ['av_rageon', 'av_titan', 'av_nexus'];
