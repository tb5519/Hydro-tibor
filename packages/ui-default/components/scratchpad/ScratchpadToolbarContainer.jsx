import { getActiveIdeRuntime } from '../ide/runtime';
import { isIdeRunning } from '../ide/types';
import _ from 'lodash';
import PropTypes from 'prop-types';
import React from 'react';
import { connect } from 'react-redux';
import Icon from 'vj/components/react/IconComponent';
import { getAvailableLangs, i18n, request } from 'vj/utils';
import ScratchpadThemePicker from './ScratchpadThemePicker';
import IdeFontSizeControl from '../ide/IdeFontSizeControl';
import IdeFilesControl from '../ide/IdeFilesControl';
import IdeCapacityBadge from '../ide/IdeCapacityBadge';
import { ScratchpadLanguageArt } from './ScratchpadControlArt';
import Toolbar, {
  ToolbarButtonComponent as ToolbarButton,
  ToolbarItemComponent as ToolbarItem,
} from './ToolbarComponent';

function normalizeRecordId(value) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value === 'string' || typeof value === 'number') return `${value}`;
  if (value.$oid) return `${value.$oid}`;
  if (value.oid) return `${value.oid}`;
  if (typeof value.toHexString === 'function') return value.toHexString();
  return '';
}

function getSubmitRecordId(payload) {
  const values = [
    payload,
    payload?.data,
    payload?.data?.data,
    payload?.body,
    payload?.body?.data,
    payload?.response,
    payload?.response?.data,
  ];
  for (const value of values) {
    if (typeof value === 'string' || typeof value === 'number') {
      const directRecordId = normalizeRecordId(value);
      if (directRecordId) return directRecordId;
    }
    const recordId = normalizeRecordId(value?.rid || value?.recordId || value?._id);
    if (recordId) return recordId;
  }
  return '';
}

const availableLangs = getAvailableLangs(UiContext.pdoc.config.langs);
const keys = Object.keys(availableLangs);

function isUnavailableReplayLanguage(lang) {
  return !!UiContext.recordReplay && !availableLangs[lang];
}

const mapStateToProps = (state) => ({
  pretestVisible: state.ui.pretest.visible,
  recordsVisible: state.ui.records.visible,
  isPosting: state.ui.isPosting,
  isRunning: state.pretest.isRunning,
  pretestWaitSec: state.ui.pretestWaitSec,
  submitWaitSec: state.ui.submitWaitSec,
  formalSubmitCount: state.ui.formalSubmitRids.length,
  editorLang: state.editor.lang,
  editorCode: state.editor.code,
  pretestInput: state.pretest.input,
});

const mapDispatchToProps = (dispatch) => ({
  togglePanel(uiElement) {
    dispatch({
      type: 'SCRATCHPAD_UI_TOGGLE_VISIBILITY',
      payload: { uiElement },
    });
  },
  setEditorLanguage(lang) {
    dispatch({
      type: 'SCRATCHPAD_EDITOR_SET_LANG',
      payload: lang,
    });
  },
  postPretest(props) {
    if (UiContext.homeworkReview || UiContext.homeworkReferenceReadOnly || !availableLangs[props.editorLang]) return;
    if (UiContext.ideMode) {
      const runtime = getActiveIdeRuntime();
      runtime?.command({ type: isIdeRunning(runtime.snapshot().state) ? 'stop' : 'run' });
      return;
    }
    const req = request.post(UiContext.postSubmitUrl, {
      lang: props.editorLang,
      code: props.editorCode,
      input: [props.pretestInput],
      pretest: true,
      source: 'scratchpad',
    });
    dispatch({
      type: 'SCRATCHPAD_POST_PRETEST',
      payload: req,
    });
  },
  postSubmit(props) {
    if (UiContext.homeworkReview || UiContext.homeworkReferenceReadOnly || !availableLangs[props.editorLang]) return;
    const req = request.post(UiContext.postSubmitUrl, {
      lang: props.editorLang,
      code: props.editorCode,
      source: 'scratchpad',
    }).then((payload) => {
      // Register the record as soon as the submit endpoint returns. The
      // WebSocket result may arrive before the promise middleware updates
      // Redux, especially for fast full-score submissions.
      const recordId = getSubmitRecordId(payload);
      if (recordId) {
        dispatch({
          type: 'SCRATCHPAD_FORMAL_SUBMIT_REGISTER',
          payload: { rid: recordId },
        });
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('hydro:formal-submit', {
            detail: { rid: recordId },
          }));
        }
      }
      return payload;
    });
    dispatch({
      type: 'SCRATCHPAD_POST_SUBMIT',
      payload: req,
    });
  },
  loadSubmissions() {
    if (UiContext.homeworkReview || UiContext.homeworkReferenceReadOnly) return;
    dispatch({
      type: 'SCRATCHPAD_RECORDS_LOAD_SUBMISSIONS',
      payload: request.get(UiContext.getSubmissionsUrl),
    });
  },
  tick() {
    dispatch({
      type: 'SCRATCHPAD_WAITING_TICK',
    });
  },
});

export default connect(mapStateToProps, mapDispatchToProps)(class ScratchpadToolbarContainer extends React.PureComponent {
  static contextTypes = {
    store: PropTypes.object,
  };

  constructor(props) {
    super(props);
    this.state = { ideState: 'idle', ideMessage: '' };
    if (keys.length && !UiContext.homeworkReview && !UiContext.recordReplay && !availableLangs[this.props.editorLang]) {
      // preference not allowed
      const key = this.props.editorLang ? keys.filter((i) => typeof availableLangs[i].pretest === 'string')
        .find((i) => availableLangs[i].pretest.split('.')[0] === this.props.editorLang.split('.')[0]) : '';
      this.props.setEditorLanguage(key || keys[0]);
    }
  }

  componentDidMount() {
    if (UiContext.ideMode) {
      this.bindIde = () => {
        this.ideUnsubscribe?.();
        this.ideUnsubscribe = getActiveIdeRuntime()?.subscribe((value) => this.setState({ ideState: value.state, ideMessage: value.message }));
      };
      window.addEventListener('hydro:ide-runtime-ready', this.bindIde);
      this.bindIde();
    }
    if (this.props.recordsVisible) this.props.loadSubmissions();
  }

  componentWillUnmount() {
    this.ideUnsubscribe?.();
    if (this.bindIde) window.removeEventListener('hydro:ide-runtime-ready', this.bindIde);
  }

  componentDidUpdate(prevProps) {
    if (this.props.recordsVisible && (
      !prevProps.recordsVisible
      || this.props.formalSubmitCount > prevProps.formalSubmitCount
    )) {
      this.props.loadSubmissions();
    }
    if (this.props.pretestWaitSec > 0 || this.props.submitWaitSec > 0) {
      setTimeout(() => this.props.tick(), 1000);
    }
  }

  render() {
    const review = UiContext.homeworkReview;
    const readOnly = !!review || UiContext.homeworkReferenceReadOnly;
    const ideRunning = UiContext.ideMode && isIdeRunning(this.state.ideState);
    const ideRunLabel = ideRunning ? '停止运行' : '运行代码';
    const unavailableReplayLanguage = isUnavailableReplayLanguage(this.props.editorLang);
    const unavailableLanguage = !availableLangs[this.props.editorLang];
    const noAvailableLanguages = !readOnly && !keys.length;
    let canUsePretest = UiContext.pdoc.config?.type === 'default';
    const langInfo = availableLangs[this.props.editorLang];
    if (UiContext.pdoc.config?.type === 'remote_judge' && langInfo) {
      if (langInfo.pretest) canUsePretest = true;
      if (langInfo.validAs && !langInfo.hidden) canUsePretest = true;
    }
    if (langInfo?.pretest === false) canUsePretest = false;
    if (UiContext.ideMode) canUsePretest = true;
    if (readOnly) canUsePretest = false;
    const copyReviewTitle = !review?.ownAnswerUrl
      ? '当前账号没有这道题的独立作答权限'
      : review.rid
        ? '替换你的本题草稿，修改后可自行递交'
        : '该学员尚未提交，打开我的作答以演示讲解';
    return (
      <Toolbar role="toolbar" aria-label="代码编辑工具栏">
        <div className="scratchpad__toolbar__actions">
          <ToolbarItem className="scratchpad__toolbar__language">
            <ScratchpadLanguageArt>
              <select
                className="select"
                aria-label={i18n('Language')}
                disabled={this.props.isPosting || readOnly || noAvailableLanguages}
                value={this.props.editorLang}
                onChange={(ev) => this.props.setEditorLanguage(ev.target.value)}
              >
                {(review || unavailableReplayLanguage) && !availableLangs[this.props.editorLang] && (
                  <option value={this.props.editorLang} disabled={unavailableReplayLanguage}>
                    {window.LANGS?.[this.props.editorLang]?.display
                      || UiContext.recordReplay?.langName || this.props.editorLang || '暂无提交'}
                    {unavailableReplayLanguage ? '（已停用）' : ''}
                  </option>
                )}
                {_.map(availableLangs, (val, key) => (
                  <option value={key} key={key}>{val.display}</option>
                ))}
                {noAvailableLanguages && !UiContext.recordReplay && <option value="">暂无可用语言</option>}
              </select>
            </ScratchpadLanguageArt>
          </ToolbarItem>
          {canUsePretest && (
            <ToolbarButton
              disabled={UiContext.ideMode ? unavailableLanguage || this.state.ideState === 'stopping' : unavailableLanguage || this.props.isPosting || this.props.isRunning || !!this.props.pretestWaitSec}
              className="scratchpad__toolbar__pretest"
              controlArt={ideRunning ? undefined : "run"}
              artLabel={UiContext.ideMode ? ideRunLabel : i18n('Run Pretest')}
              artStatus={UiContext.ideMode ? null : this.props.isRunning ? '运行中…' : this.props.isPosting ? '提交中…' : this.props.pretestWaitSec ? `${this.props.pretestWaitSec}s` : null}
              aria-busy={this.props.isRunning || this.props.isPosting}
              onClick={() => this.props.postPretest(this.props)}
              data-global-hotkey="f9"
              data-tooltip={`${UiContext.ideMode ? ideRunLabel : i18n('Pretest Your Code')} (F9)`}
            >
              {ideRunning ? <span aria-hidden="true">■</span> : <Icon name="play" />}
              <span>{UiContext.ideMode ? ideRunLabel : i18n('Run Pretest')}</span>
              {this.props.pretestWaitSec
                ? <span className="scratchpad__toolbar__wait">{this.props.pretestWaitSec}s</span>
                : <kbd>F9</kbd>}
            </ToolbarButton>
          )}
          {!UiContext.ideMode && !readOnly && (
            <ToolbarButton
              disabled={unavailableLanguage || this.props.isPosting || !!this.props.submitWaitSec}
              className="scratchpad__toolbar__submit"
              controlArt="submit"
              artLabel={i18n('Submit Solution')}
              artStatus={this.props.isPosting ? '提交中…' : this.props.submitWaitSec ? `${this.props.submitWaitSec}s` : null}
              aria-busy={this.props.isPosting}
              onClick={() => this.props.postSubmit(this.props)}
              data-global-hotkey="f10"
              data-tooltip={`${i18n('Submit Your Code')} (F10)`}
            >
              <Icon name="send" />
              <span>{i18n('Submit Solution')}</span>
              {this.props.submitWaitSec
                ? <span className="scratchpad__toolbar__wait">{this.props.submitWaitSec}s</span>
                : <kbd>F10</kbd>}
            </ToolbarButton>
          )}
          {UiContext.ideMode && <span className="scratchpad__toolbar__ide-status" role="status">{this.state.ideState === 'compiling' ? '正在编译…' : this.state.ideState === 'waiting-input' ? '等待终端输入' : this.state.ideState === 'running' ? '运行中' : this.state.ideMessage}</span>}
          {noAvailableLanguages && (
            <span className="scratchpad__toolbar__wait" role="status">当前题目的可用语言与老师设置不一致，请联系老师调整。</span>
          )}
          {unavailableReplayLanguage && !noAvailableLanguages && (
            <span className="scratchpad__toolbar__wait" role="status">原语言已停用，请先切换语言</span>
          )}
          {review && <span className="scratchpad__review-label">{review.name} 的作答<span>只读</span></span>}
          {review && (
            <ToolbarButton
              className="scratchpad__toolbar__copy-review"
              data-homework-review-copy
              disabled={!review.ownAnswerUrl}
              title={copyReviewTitle}
            >
              <Icon name="copy" />
              <span>复制到我的作答</span>
            </ToolbarButton>
          )}
        </div>
        <div className="scratchpad__toolbar__views">
          {review && UiContext.homeworkReviewMistake && (
            <ToolbarButton
              className="scratchpad__toolbar__mistake"
              data-homework-review-mistake
              disabled={UiContext.homeworkReviewMistake.added}
              title={`加入「${UiContext.homeworkReviewMistake.studentName}」的错题集`}
            >
              <Icon name="book" />
              <span data-homework-review-mistake-label>
                {UiContext.homeworkReviewMistake.added ? '已加入' : '加入'}{UiContext.homeworkReviewMistake.studentName}的错题集
              </span>
            </ToolbarButton>
          )}
          {UiContext.ideMode && <IdeFilesControl />}
          <ScratchpadThemePicker />
          {UiContext.ideMode && <><IdeFontSizeControl /><IdeCapacityBadge language={this.props.editorLang}/></>}
          {canUsePretest && !UiContext.ideMode && (
            <ToolbarButton
              controlArt="pretestTab"
              artLabel={i18n('Pretest')}
              activated={this.props.pretestVisible}
              onClick={() => this.props.togglePanel('pretest')}
              data-global-hotkey="alt+p"
              data-tooltip={`${i18n('Toggle Pretest Panel')} (Alt+P)`}
            >
              <Icon name="edit" />
              <span>{i18n('Pretest')}</span>
            </ToolbarButton>
          )}
          {!UiContext.ideMode && UiContext.canViewRecord && (
            <ToolbarButton
              controlArt="recordsTab"
              artLabel={i18n('Records')}
              activated={this.props.recordsVisible}
              onClick={() => this.props.togglePanel('records')}
              data-global-hotkey="alt+r"
              data-tooltip={`${i18n('Toggle Records Panel')} (Alt+R)`}
            >
              <Icon name="flag" />
              <span>{i18n('Records')}</span>
            </ToolbarButton>
          )}
          {!UiContext.ideMode && (
            <ToolbarButton
              className="scratchpad__toolbar__exit"
              controlArt="close"
              data-global-hotkey="alt+q"
              data-tooltip={`${i18n('Quit Scratchpad')} (Alt+Q)`}
              aria-label={`${i18n('Quit Scratchpad')} (Alt+Q)`}
              name="problem-sidebar__quit-scratchpad"
            >
              <Icon name="close" />
            </ToolbarButton>
          )}
        </div>
      </Toolbar>
    );
  }
});
