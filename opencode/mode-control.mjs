export const imageModes = [
  { id: 'harness:generate', label: 'Генерация изображений' },
  { id: 'harness:edit', label: 'Редактирование изображений' },
];

export function createModeControl({ isAvailable, mode, setMode }) {
  const controls = new WeakMap();
  return function modeControl(control) {
    if (!controls.has(control)) {
      controls.set(control, {
        ...control,
        current: () => mode() || control.current(),
        options: () => {
          const base = control.options().filter(({ id }) => id !== 'plan');
          return isAvailable() ? [...base, ...imageModes] : base;
        },
        onSelect(id) {
          if (imageModes.some((item) => item.id === id)) {
            if (isAvailable()) setMode(id);
            return;
          }
          if (id === 'plan') return;
          setMode('');
          control.onSelect(id);
        },
      });
    }
    return controls.get(control);
  };
}
