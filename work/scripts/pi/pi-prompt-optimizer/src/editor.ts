import { CustomEditor, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type EditorComponent, isKeyRelease, isKeyRepeat, matchesKey } from "@earendil-works/pi-tui";
import type { Draft } from "./draft.ts";

export function installEditor(ctx: ExtensionContext, state: Draft) {
  const previous = ctx.ui.getEditorComponent();
  let installed: EditorComponent | undefined;
  let submitting = false;

  ctx.ui.setEditorComponent((tui, theme, keys) => {
    const editor: EditorComponent = previous?.(tui, theme, keys) ?? new CustomEditor(tui, theme, keys, { embedWorkingStatus: true });
    installed = editor;
    const native = editor.handleInput.bind(editor);
    state.bindEditor(editor, keys);

    editor.handleInput = data => {
      if (isKeyRelease(data)) {
        if (editor.wantsKeyRelease) native(data);
        return;
      }
      const menuOpen = "isShowingAutocomplete" in editor && typeof editor.isShowingAutocomplete === "function" && editor.isShowingAutocomplete();
      if (!menuOpen) {
        const { refineKey, undoKey } = state.shortcuts;
        if (refineKey && matchesKey(data, refineKey)) {
          if (!isKeyRepeat(data)) state.start();
          return;
        }
        if (undoKey && matchesKey(data, undoKey)) {
          if (isKeyRepeat(data) || state.undoOptimization()) return;
        }
      }
      if (state.queued) {
        const dequeue = keys.matches(data, "app.message.dequeue");
        const interrupt = keys.matches(data, "app.interrupt") && !menuOpen && !ctx.isIdle();
        if (dequeue || interrupt) {
          if (interrupt || state.shouldDequeueNative) native(data);
          state.dequeue();
          return;
        }
      }
      if (!menuOpen && state.canQueue) {
        if (keys.matches(data, "app.message.followUp")) {
          state.enqueue("followUp");
          return;
        }
        if (keys.matches(data, "tui.input.submit")) {
          // submitValue 先清空输入框再调用 onSubmit，不能把这次清空误判为用户改稿。
          const submit = editor.onSubmit;
          submitting = true;
          editor.onSubmit = () => state.enqueue("steer");
          try {
            native(data);
          } finally {
            editor.onSubmit = submit;
            submitting = false;
            state.editorChanged();
          }
          return;
        }
      }
      native(data);
    };
    return editor;
  });

  // InteractiveMode 会在工厂返回后才接入原生 onChange。保留它，同时观察外部编辑器、
  // 粘贴、历史及直接 setText 导致的变化，而不只在键盘输入结束后比较字符串。
  if (installed) {
    const onChange = installed.onChange;
    installed.onChange = text => {
      onChange?.(text);
      if (!submitting) state.editorChanged();
    };
  }
}
