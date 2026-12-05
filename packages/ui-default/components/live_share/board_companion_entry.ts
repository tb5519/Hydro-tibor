import { isPrivateTeacherTab } from '../private_teacher_tab';
import { isIPad } from './ipad';

export function startBoardCompanion(context: any) {
  const endpoint = context?.boardCompanionUrl || context?.liveShare?.boardCompanionUrl;
  const uid = Number(window.UserContext?._id);
  if (!endpoint || !(uid > 1) || window.top !== window || !isIPad() || isPrivateTeacherTab()) return;
  void import(/* webpackChunkName: "ipad-board-companion" */ './board_companion')
    .then(({ installBoardCompanion }) => installBoardCompanion(endpoint, uid, context.boardCompanionLogin || ''))
    .catch(error => console.warn('Unable to open iPad board connection', error));
}
