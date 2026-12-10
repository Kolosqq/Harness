const imageMode = 'harness:images';

export function createModeControl({ isAvailable, isImageMode, openImages, closeImages }) {
  const controls = new WeakMap();
  return function modeControl(control) {
    if (!controls.has(control)) {
      controls.set(control, {
        ...control,
        current: () => isImageMode() ? imageMode : control.current(),
        options: () => {
          const base = control.options().filter(({ id }) => id !== 'plan');
          return isAvailable() ? [...base, { id: imageMode, label: 'Изображения' }] : base;
        },
        onSelect(id) {
          if (id === imageMode) {
            if (isAvailable()) void openImages();
            return;
          }
          if (id === 'plan') return;
          closeImages();
          control.onSelect(id);
        },
      });
    }
    return controls.get(control);
  };
}
