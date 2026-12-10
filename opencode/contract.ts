import { Ipc } from '@opencode/plugin/gui';
import { Schema as S } from 'effect';

const ImageKey = S.Struct({ session: S.String, id: S.String });
const ImageModel = S.Literals(['klein', 'dev']);
const ImageSearch = S.Literals(['auto', 'always', 'off']);
const ImageReference = S.Struct({ title: S.String, url: S.String });
const Rect = S.Tuple([S.Number, S.Number, S.Number, S.Number]);
const CatalogueItem = S.Struct({ name: S.String, label: S.String, description: S.String, sizeBytes: S.Number });

export const Local = Ipc.define({
  id: 'harness-local.runtime',
  state: S.Struct({
    kind: S.optional(S.String),
    progress: S.optional(S.Struct({ phase: S.String, percent: S.optional(S.Number) })),
  }),
  methods: {
    models: { output: S.Struct({
      catalogue: S.Array(CatalogueItem),
      installed: S.Array(S.Struct({ name: S.String, loaded: S.NullOr(S.Boolean), sizeBytes: S.NullOr(S.Number) })),
    }) },
    install: { input: S.String },
    deleteModel: { input: S.String },
    importModel: {},
    cancel: {},
    context: { output: S.Struct({ requested: S.Number, active: S.optional(S.Number), warning: S.optional(S.String) }) },
    changeContext: { input: S.Number },
    searchProvider: { output: S.String },
    changeSearchProvider: { input: S.String },
    pickImages: { input: S.String, output: S.Array(S.Struct({ id: S.String, title: S.String })) },
    forgetImage: { input: S.String },
    prepareImage: { input: ImageModel },
    prepareLama: {},
    prepareSegment: {},
    importImage: { input: S.Struct({ session: S.String, source: S.String }), output: S.String },
    editImage: { input: S.Struct({
      session: S.String, id: S.String, model: S.Literals(['auto', 'lama', 'flux', 'dev']), prompt: S.String,
      mask: S.optional(S.String), margins: S.optional(Rect), crop: S.optional(Rect),
      resize: S.optional(S.Tuple([S.Number, S.Number])),
    }), output: S.String },
    selectImageObject: { input: S.Struct({ session: S.String, id: S.String, subject: S.String }), output: S.String },
    makeImage: { input: S.Struct({ session: S.String, prompt: S.String,
      sources: S.Array(S.String), parent: S.optional(S.String), model: ImageModel, search: ImageSearch,
    }), output: S.String },
    images: { input: S.String, output: S.Array(S.Struct({ id: S.String, prompt: S.String, date: S.Number,
      parent: S.optional(S.String), model: S.optional(ImageModel), references: S.optional(S.Array(ImageReference)),
      notice: S.optional(S.String),
    })) },
    referencePreview: { input: S.Struct({ session: S.String, id: S.String, index: S.Number }), output: S.String },
    openReference: { input: S.String },
    preview: { input: ImageKey, output: S.String },
    chatPreview: { input: ImageKey, output: S.String },
    saveImage: { input: ImageKey },
  },
});
