export const settingsSections = [
  { id: 'general', label: 'General', icon: 'i-hugeicons-settings-02' },
  { id: 'projects', label: 'Projects', icon: 'i-hugeicons-folder-02' },
  { id: 'threads', label: 'Threads', icon: 'i-hugeicons-bubble-chat' },
  { id: 'chat', label: 'Chat', icon: 'i-hugeicons-message-01' },
  { id: 'diffs', label: 'Diffs', icon: 'i-hugeicons-git-branch' },
  { id: 'appearance', label: 'Appearance', icon: 'i-hugeicons-paint-brush-02' },
  { id: 'notifications', label: 'Notifications', icon: 'i-hugeicons-notification-02' },
  { id: 'keybindings', label: 'Keyboard', icon: 'i-hugeicons-keyboard' },
  { id: 'providers', label: 'Providers', icon: 'i-hugeicons-ai-chip' },
  { id: 'access', label: 'Access', icon: 'i-hugeicons-shield-01' },
  { id: 'environments', label: 'Environments', icon: 'i-hugeicons-computer' },
  { id: 'archived', label: 'Archive', icon: 'i-hugeicons-archive-02' },
  { id: 'maintenance', label: 'Maintenance', icon: 'i-hugeicons-wrench-01' },
  { id: 'about', label: 'About', icon: 'i-hugeicons-information-circle' },
] as const

export type SettingsSection = typeof settingsSections[number]['id']

export function settingsSection(pathname: string): SettingsSection | null {
  if (pathname === '/settings' || pathname === '/settings/') return 'general'
  return settingsSections.find(section => pathname === `/settings/${section.id}`)?.id ?? null
}

export function workspaceReturn(value: string | null): string {
  if (!value?.startsWith('/') || value.startsWith('//')) return '/'
  const base = 'http://harness.local'
  if (!URL.canParse(value, base)) return '/'
  const url = new URL(value, base)
  if (url.origin !== base || (url.pathname !== '/' && !/^\/s\/[1-9]\d*$/.test(url.pathname))) return '/'
  return url.pathname + url.search + url.hash
}
