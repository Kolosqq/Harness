import { For, Show, createEffect, createResource, createSignal, onCleanup } from 'solid-js';

const point = (event, canvas) => {
  const box = canvas.getBoundingClientRect();
  return [(event.clientX - box.left) * canvas.width / box.width, (event.clientY - box.top) * canvas.height / box.height];
};

export function ImageEditor(props) {
  const [history, setHistory] = createSignal([{ id: props.image.id, mask: '' }]);
  const [step, setStep] = createSignal(0);
  const frame = () => history()[step()];
  const id = () => frame().id;
  const key = () => ({ session: props.image.session, id: id() });
  const [preview] = createResource(key, (value) => props.api.preview(value));
  const [original] = createResource(() => props.api.preview(props.image));
  const [compare, setCompare] = createSignal(false);
  const [tool, setTool] = createSignal('brush');
  const [brush, setBrush] = createSignal(48);
  const [zoom, setZoom] = createSignal(1);
  const [pan, setPan] = createSignal([0, 0]);
  const [size, setSize] = createSignal([0, 0]);
  const [prompt, setPrompt] = createSignal('');
  const [subject, setSubject] = createSignal('');
  const [model, setModel] = createSignal('auto');
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal('');
  const [geometry, setGeometry] = createSignal('crop');
  let canvas!: HTMLCanvasElement;
  let viewport!: HTMLDivElement;
  let geometryForm!: HTMLFormElement;
  let drag;
  let maskRevision = 0;
  let visibleId = '';
  const view = () => (compare() ? original() : preview());
  const ctx = () => canvas.getContext('2d', { willReadFrequently: true })!;

  function recordFrame(entry) {
    const rows = [...history().slice(0, step() + 1), entry].slice(-20);
    setHistory(rows);
    setStep(rows.length - 1);
  }
  function recordMask() {
    const pixels = ctx().getImageData(0, 0, canvas.width, canvas.height).data;
    let hasMask = false;
    for (let index = 3; index < pixels.length; index += 4) {
      if (!pixels[index]) continue;
      hasMask = true;
      break;
    }
    recordFrame({ id: id(), mask: hasMask ? canvas.toDataURL() : '' });
  }
  async function loadMask(url, fromSegmentation = false) {
    const revision = ++maskRevision;
    if (!url) {
      ctx().clearRect(0, 0, canvas.width, canvas.height);
      return;
    }
    const image = new Image();
    image.src = url;
    await image.decode();
    if (revision !== maskRevision) return;
    ctx().clearRect(0, 0, canvas.width, canvas.height);
    ctx().drawImage(image, 0, 0, canvas.width, canvas.height);
    if (!fromSegmentation) return;
    const pixels = ctx().getImageData(0, 0, canvas.width, canvas.height);
    for (let index = 0; index < pixels.data.length; index += 4) {
      const active = pixels.data[index] > 100 && pixels.data[index + 3] > 0;
      pixels.data[index] = 255;
      pixels.data[index + 1] = 56;
      pixels.data[index + 2] = 123;
      pixels.data[index + 3] = active ? 255 : 0;
    }
    ctx().putImageData(pixels, 0, 0);
    recordMask();
  }
  function loaded(event) {
    if (compare()) return;
    const { naturalWidth, naturalHeight } = event.currentTarget;
    if (canvas.width !== naturalWidth || canvas.height !== naturalHeight) {
      canvas.width = naturalWidth;
      canvas.height = naturalHeight;
    }
    visibleId = id();
    setSize([naturalWidth, naturalHeight]);
    void loadMask(frame().mask);
  }
  createEffect(() => {
    const current = frame();
    if (canvas && visibleId === current.id) void loadMask(current.mask);
  });
  onCleanup(() => { maskRevision++; });

  function draw(start, end) {
    const context = ctx();
    context.globalCompositeOperation = tool() === 'eraser' ? 'destination-out' : 'source-over';
    context.strokeStyle = '#ff387b';
    context.fillStyle = '#ff387b';
    context.lineWidth = brush();
    context.lineCap = 'round';
    context.beginPath();
    if (start) {
      context.moveTo(...start);
      context.lineTo(...end);
      context.stroke();
    } else {
      context.arc(...end, brush() / 2, 0, Math.PI * 2);
      context.fill();
    }
    context.globalCompositeOperation = 'source-over';
  }

  function pointerDown(event) {
    if (event.button !== 0 || compare() || busy() || !size()[0] || visibleId !== id()) return;
    viewport.setPointerCapture(event.pointerId);
    const physical = [event.clientX, event.clientY];
    if (tool() === 'hand') { drag = { physical, pan: pan() }; return; }
    maskRevision++;
    const position = point(event, canvas);
    drag = { position };
    draw(undefined, position);
  }
  function pointerMove(event) {
    if (!drag) return;
    if (drag.pan) {
      setPan([drag.pan[0] + event.clientX - drag.physical[0], drag.pan[1] + event.clientY - drag.physical[1]]);
    } else {
      const position = point(event, canvas);
      draw(drag.position, position);
      drag.position = position;
    }
  }
  function pointerUp() {
    if (drag?.position) recordMask();
    drag = undefined;
  }

  async function act(operation) {
    if (busy() || props.api.state()?.kind) return;
    setBusy(true);
    setError('');
    try { await operation(); }
    catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { setBusy(false); }
  }
  function maskPng() {
    const temporary = document.createElement('canvas');
    temporary.width = canvas.width;
    temporary.height = canvas.height;
    const exportContext = temporary.getContext('2d')!;
    const pixels = ctx().getImageData(0, 0, canvas.width, canvas.height);
    for (let index = 0; index < pixels.data.length; index += 4) {
      const value = pixels.data[index + 3] ? 255 : 0;
      pixels.data[index] = pixels.data[index + 1] = pixels.data[index + 2] = value;
      pixels.data[index + 3] = 255;
    }
    exportContext.putImageData(pixels, 0, 0);
    return temporary.toDataURL();
  }
  async function edit(options) {
    setCompare(false);
    const next = await props.api.editImage({ ...key(), model: model(), prompt: '', ...options });
    recordFrame({ id: next, mask: '' });
    props.onResult(next);
  }
  function applyGeometry() {
    if (!geometryForm.reportValidity()) return;
    const values = new FormData(geometryForm);
    const numbers = () => [...values.values()].map(Number);
    const options = geometry() === 'extend' ? { margins: numbers(), prompt: prompt() }
      : geometry() === 'resize' ? { resize: numbers() } : { crop: numbers() };
    void act(() => edit(options));
  }
  function moveHistory(delta) {
    setCompare(false);
    setStep(step() + delta);
    props.onResult(id());
  }
  const ui = props.ui;
  const disabled = () => busy() || Boolean(props.api.state()?.kind);
  return <ui.Dialog title="Редактирование изображения" size="x-large" footer={
    <div class="harness-image-actions">
      <ui.Button variant="ghost" disabled={disabled()} onClick={() => void act(() => props.api.saveImage(key()))}>Сохранить PNG</ui.Button>
      <ui.Button variant="contrast" disabled={disabled()} onClick={() => void act(async () => {
        await props.onReturn(key());
        props.close();
      })}>В чат</ui.Button>
    </div>
  }>
    <div class="harness-editor">
      <div class="harness-image-actions">
        <For each={ [['brush', 'Кисть'], ['eraser', 'Ластик'], ['hand', 'Перемещение']] }>{([value, label]) =>
          <button type="button" aria-pressed={tool() === value} onClick={() => setTool(value)}>{label}</button>
        }</For>
        <label>Размер кисти <input type="range" min="4" max="300" value={brush()}
          onInput={(event) => setBrush(Number(event.currentTarget.value))} /> {brush()} px</label>
        <label>Масштаб <input type="range" min="0.5" max="4" step="0.1" value={zoom()}
          onInput={(event) => setZoom(Number(event.currentTarget.value))} /> {Math.round(zoom() * 100)}%</label>
      </div>
      <div ref={viewport} class="harness-editor-viewport" onPointerDown={pointerDown} onPointerMove={pointerMove}
        onPointerUp={pointerUp} onPointerCancel={pointerUp} data-tool={tool()}>
        <div class="harness-editor-layer" style={{ transform: `translate(${pan()[0]}px, ${pan()[1]}px) scale(${zoom()})` }}>
          <img src={view()} alt={compare() ? 'Исходное изображение' : 'Обрабатываемое изображение'} onLoad={loaded} draggable={false} />
          <canvas ref={canvas} aria-label="Маска выделения" hidden={compare()} />
        </div>
      </div>
      <div class="harness-image-actions">
        <ui.Button variant="ghost" disabled={disabled() || step() === 0} onClick={() => moveHistory(-1)}>Отменить</ui.Button>
        <ui.Button variant="ghost" disabled={disabled() || step() === history().length - 1} onClick={() => moveHistory(1)}>Повторить</ui.Button>
        <ui.Button variant="ghost" disabled={disabled() || !frame().mask} onClick={() => {
          ctx().clearRect(0, 0, canvas.width, canvas.height); recordMask();
        }}>Очистить маску</ui.Button>
        <button type="button" aria-pressed={compare()} disabled={id() === props.image.id} onClick={() => setCompare(!compare())}>До / после</button>
        <span>{size().join(' × ')} px</span>
      </div>
      <div class="harness-image-actions">
        <input aria-label="Объект для выделения" placeholder="Например, жёлтая сумка" value={subject()} onInput={(event) => setSubject(event.currentTarget.value)} />
        <ui.Button disabled={disabled() || !subject().trim()} onClick={() => void act(async () => {
          setCompare(false);
          await loadMask(await props.api.selectImageObject({ ...key(), subject: subject().trim() }), true);
        })}>Выделить объект</ui.Button>
      </div>
      <div class="harness-image-actions">
        <input aria-label="Описание замены" placeholder="Что должно появиться в выделении?" value={prompt()} onInput={(event) => setPrompt(event.currentTarget.value)} />
        <ui.Button disabled={disabled() || !frame().mask} onClick={() => void act(() => edit({ mask: maskPng() }))}>Удалить</ui.Button>
        <ui.Button disabled={disabled() || !frame().mask || !prompt().trim()} onClick={() => void act(() => edit({ mask: maskPng(), prompt: prompt() }))}>Заменить</ui.Button>
      </div>
      <details><summary>Размер и холст</summary>
        <div class="harness-image-actions">
          <select aria-label="Операция с холстом" value={geometry()} onChange={(event) => setGeometry(event.currentTarget.value)}>
            <option value="crop">Обрезать</option><option value="extend">Расширить</option><option value="resize">Изменить разрешение</option>
          </select>
          <form ref={geometryForm} class="harness-image-actions" onSubmit={(event) => { event.preventDefault(); applyGeometry(); }}>
            <For each={geometry() === 'extend' ? ['Слева', 'Сверху', 'Справа', 'Снизу'] : geometry() === 'resize' ? ['Ширина', 'Высота'] : ['X', 'Y', 'Ширина', 'Высота']}>{(label) =>
              <label>{label} <input type="number" name={label} min={['Ширина', 'Высота'].includes(label) ? 1 : 0}
                max="8192" step="1" required value={label === 'Ширина' ? size()[0] : label === 'Высота' ? size()[1] : 0} /></label>
            }</For>
            <ui.Button type="submit" disabled={disabled() || size()[0] === 0}>Применить</ui.Button>
          </form>
        </div>
      </details>
      <details><summary>Расширенные настройки</summary>
        <div class="harness-image-actions">
          <label>Движок редактора <select value={model()} onChange={(event) => setModel(event.currentTarget.value)}>
            <option value="auto">Авто</option><option value="lama">LaMa</option><option value="flux">FLUX.2 Klein</option>
            <option value="dev">FLUX.2 Dev Q4</option>
          </select></label>
          <ui.Button disabled={disabled()} onClick={() => void act(() => props.api.prepareLama())}>Установить LaMa</ui.Button>
          <ui.Button disabled={disabled()} onClick={() => void act(() => props.api.prepareSegment())}>Установить SAM 3</ui.Button>
        </div>
      </details>
      <Show when={props.api.state()?.kind === 'image'}><props.Progress api={props.api} ui={ui} /></Show>
      <Show when={error() || preview.error}><p role="alert">{error() || preview.error?.message}</p></Show>
    </div>
  </ui.Dialog>;
}
