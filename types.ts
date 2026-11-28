
export type LinkItemType = 'web' | 'app';
export type TargetOS = 'win32' | 'linux' | 'darwin' | 'all';

export interface ChromeProfileRef {
  /** 'auto' matches the space's email in the detected Chromium browser; 'system' forces OS default browser; 'profile' targets a specific browser profile */
  mode: 'auto' | 'system' | 'profile';
  /** Browser identifier (e.g. "chrome", "brave", "edge", "arc", "vivaldi", "chromium") */
  browserId?: string;
  /** Human-readable browser name (e.g. "Google Chrome", "Brave") */
  browserName?: string;
  /** Chrome/Chromium profile folder name (e.g. "Default", "Profile 9") */
  directory?: string;
  /** Profile display name (e.g. "Kálma") for cross-device matching */
  name?: string;
  /** Signed-in Google email on the browser profile (primary cross-device matcher) */
  email?: string;
}

export interface LinkItem {
  id: string;
  title: string;
  url: string;
  itemType?: LinkItemType; // Defaults to 'web'; 'app' launches local PC software on Desktop
  targetOs?: TargetOS; // Which desktop OS displays this app ('win32' | 'linux' | 'darwin' | 'all')
  launchArgs?: string; // Optional CLI arguments for local PC software
  chromeProfile?: ChromeProfileRef | null; // Optional per-link Chrome profile override (null/undefined inherits space default)
  customIconUrl?: string; // Optional custom image URL or local extracted icon data URL
  categoryId?: string | null; // If null, it's on the root desktop
  createdAt: number;
}

export interface Category {
  id: string;
  title: string;
  parentId?: string | null; // ID of the parent category, or null if root
}

export type ViewMode = 'desktop' | 'folder';
export type LayoutMode = 'grid' | 'list';
export type IconSize = 'small' | 'medium' | 'large';

export interface AppState {
  links: LinkItem[];
  categories: Category[];
}

export interface BackupData {
  links: LinkItem[];
  categories: Category[];
  appTitle: string;
  backgroundImage: string;
  logoImage: string;
  iconSize: IconSize;
  layoutMode?: LayoutMode;
  chromeProfile?: ChromeProfileRef | null;
  lastUpdated: number;
}

export interface UserProfile {
  name: string;
  email: string;
  picture: string;
}

export interface AccountTab {
  slotId: string;
  uid: string;
  email: string;
  appTitle: string;
  logoImage?: string;
}
