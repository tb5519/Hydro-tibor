import type * as monaco from 'monaco-editor';
import React from 'react';
import { connect } from 'react-redux';
import { load } from 'vj/components/monaco/loader';
import { ctx } from 'vj/context';
import { attachCodeFontWheel, attachIdeEditorFont, getIdeFontSize, steppedCodeFont } from '../ide/fontSize';
import { attachScratchpadMonacoTheme, currentScratchpadTheme, scratchpadMonacoThemeName } from './themes';

interface ScratchpadOptions {
  value?: string;
  language?: string;
  handleUpdateCode?: (str: string, event?: monaco.editor.IModelContentChangedEvent) => void;
  setFontSize?: (size: number) => void;
  settings?: any;
  pendingCommand?: string;
  commandDone?: () => void;
}

function getModelUri(monacoInstance: any, language?: string) {
  const review = UiContext.homeworkReview;
  const suffix = review ? `/review/${review.uid}/${review.rid || 'empty'}` : '';
  return monacoInstance.Uri.parse(`hydro:${UiContext.pdoc.pid || UiContext.pdoc.docId}${suffix}.${language}`);
}

export default connect((state: any) => ({
  value: state.editor.code,
  language: window.LANGS[state.editor.lang]?.monaco,
  settings: state.ui.settings.config,
  pendingCommand: state.ui.pendingCommand,
}), (dispatch) => ({
  setFontSize: (value: number) => dispatch({ type: 'SCRATCHPAD_SETTING_UPDATE', payload: { setting: 'fontSize', value } }),
  handleUpdateCode: (code: string) => {
    dispatch({
      type: 'SCRATCHPAD_EDITOR_UPDATE_CODE',
      payload: code,
    });
  },
  commandDone: () => {
    dispatch({
      type: 'SCRATCHPAD_TRIGGER_EDITOR_COMMAND',
      payload: { command: '' },
    });
  },
}))(class MonacoEditor extends React.PureComponent<ScratchpadOptions> {
  disposable: monaco.IDisposable[] = [];
  __prevent_trigger_change_event = false;
  model: monaco.editor.ITextModel;
  modelLanguage?: string;
  editor: monaco.editor.IStandaloneCodeEditor;
  containerElement: HTMLElement;
  releaseTheme?: () => void;
  releaseFont?: () => void;
  unmounted = false;

  flushDailyQuizDraft = (event: Event) => {
    if (UiContext.homeworkReview || UiContext.homeworkReferenceReadOnly || !this.editor || this.unmounted) return;
    try {
      this.props.handleUpdateCode?.(this.editor.getValue({ lineEnding: '\n', preserveBOM: false }));
    } catch {
      // Storage may be unavailable or full. Keep the only live copy open.
      event.preventDefault();
    }
  };

  async componentDidMount() {
    const value = this.props.value || '';
    const { language } = this.props;
    const { monaco, registerAction, customOptions } = await load([language]);
    if (this.unmounted || !this.containerElement) return;
    this.releaseTheme = attachScratchpadMonacoTheme(monaco, () => customOptions.theme || 'vs-light');
    const uri = getModelUri(monaco, language);
    this.model = monaco.editor.getModel(uri) || monaco.editor.createModel(value, language, uri);
    this.modelLanguage = language;
    if (this.containerElement) {
      const config: monaco.editor.IStandaloneEditorConstructionOptions = {
        fontFamily: UserContext.codeFontFamily,
        ...customOptions,
        ...(UiContext.ideMode ? { fontSize: getIdeFontSize() } : {}),
        // Monaco's ResizeObserver coalesces layout per animation frame. This
        // also follows toolbar wrapping and image loads, not only sash drags.
        automaticLayout: true,
        theme: scratchpadMonacoThemeName(currentScratchpadTheme()),
        readOnly: !!(UiContext.homeworkReview || UiContext.homeworkReferenceReadOnly),
        lineNumbers: 'on',
        glyphMargin: true,
        lightbulb: { enabled: monaco.editor.ShowLightbulbIconMode.On },
        model: this.model,
        fontLigatures: '',
      };
      this.editor = monaco.editor.create(this.containerElement, config);
      await registerAction(this.editor, this.model);
      if (this.unmounted) return;
      // The shared action registration restores editor.config asynchronously.
      // Keep the coding workspace on its own theme after that completes.
      monaco.editor.setTheme(scratchpadMonacoThemeName(currentScratchpadTheme()));
      if (UiContext.homeworkReview || UiContext.homeworkReferenceReadOnly) this.editor.updateOptions({ readOnly: true });
      this.releaseFont = UiContext.ideMode ? attachIdeEditorFont(this.editor)
        : attachCodeFontWheel(this.editor.getDomNode()!, (direction) => {
          const size = steppedCodeFont(this.editor.getOption(monaco.editor.EditorOption.fontSize), direction);
          this.editor.updateOptions({ fontSize: size });
          this.props.setFontSize?.(size);
        });
      this.disposable.push(
        this.editor.onDidChangeModelContent((event) => {
          if (!UiContext.homeworkReview && !UiContext.homeworkReferenceReadOnly && !this.__prevent_trigger_change_event) {
            this.props.handleUpdateCode?.(this.editor.getValue({ lineEnding: '\n', preserveBOM: false }), event);
          }
        }),
      );
      (window as any).editor = this.editor;
      (window as any).monaco = monaco;
      ctx.scratchpad.init(this.editor, monaco);
      window.addEventListener('hydro:daily-quiz-redirect', this.flushDailyQuizDraft);
      // The loader is an opaque fallback while Monaco initializes. A skin's
      // transparent editor must never reveal it beneath the finished editor.
      this.containerElement.setAttribute?.('data-editor-ready', 'true');
    }
  }

  async componentDidUpdate() {
    const props = this.props;
    const {
      value, language,
    } = props;
    const { monaco } = await load([language]);
    // A newer render owns the model now. Replaying an older whole-document
    // value here would also overwrite the other participant's shared edits.
    if (this.unmounted || this.props !== props) return;
    const { editor, model } = this;
    const { LF } = monaco.editor.EndOfLinePreference;
    if (model && editor && this.props.value != null && this.props.value !== model.getValue(LF, false)) {
      this.__prevent_trigger_change_event = true;
      editor.pushUndoStop();
      model.pushEditOperations(
        [],
        [
          {
            range: model.getFullModelRange(),
            text: value!,
          },
        ],
        () => null,
      );
      editor.pushUndoStop();
      this.__prevent_trigger_change_event = false;
    }
    if (model && editor && this.modelLanguage !== language) {
      const val = model.getValue(LF, false);
      model.dispose();
      this.model = monaco.editor.createModel(val, language, getModelUri(monaco, language));
      editor.setModel(this.model);
      this.modelLanguage = language;
    }
    if (editor && this.props.settings) {
      editor.updateOptions({
        ...this.props.settings,
        ...(UiContext.ideMode ? { fontSize: getIdeFontSize() } : {}),
        automaticLayout: true,
        theme: scratchpadMonacoThemeName(currentScratchpadTheme()),
        readOnly: !!(UiContext.homeworkReview || UiContext.homeworkReferenceReadOnly),
      });
    }
    if (editor && !UiContext.homeworkReview && !UiContext.homeworkReferenceReadOnly && this.props.pendingCommand) {
      editor.focus();
      editor.getAction(this.props.pendingCommand)?.run();
      this.props.commandDone();
    }
  }

  componentWillUnmount() {
    this.unmounted = true;
    window.removeEventListener('hydro:daily-quiz-redirect', this.flushDailyQuizDraft);
    if (this.editor) this.editor.dispose();
    if (this.model) this.model.dispose();
    this.disposable.map((i) => i.dispose());
    this.releaseTheme?.();
    this.releaseFont?.();
  }

  assignRef = (component) => {
    this.containerElement = component;
  };

  render() {
    return (
      <div
        ref={this.assignRef}
        style={{
          height: '100%',
          width: '100%',
        }}
        className="ScratchpadMonacoEditor"
      >
        <div className="loader-container"><div className="loader"></div></div>
      </div>
    );
  }
});
