import $ from 'jquery';
import { bindRankingBadgeCarousels, disposeRankingBadgeCarousels } from '../components/ranking_badge_carousel';
import { bindLiveRanking } from '../components/ranking_live';
import { AutoloadPage } from '../misc/Page';

export default new AutoloadPage('rankingLive', async () => {
  if (!document.querySelector('[data-ranking-live]')) return;
  bindRankingBadgeCarousels();
  $(document)
    .off('.rankingBadgeCarousels')
    .on('vjContentNew.rankingBadgeCarousels', (event) => { bindRankingBadgeCarousels(event.target); })
    .on('vjContentRemove.rankingBadgeCarousels', (event) => disposeRankingBadgeCarousels(event.target));
  if (!UiContext.rankingLiveUrl || !UiContext.rankingLiveSocket) return;
  const { default: Socket } = await import('../components/socket');
  bindLiveRanking({
    socket: new Socket(UiContext.ws_prefix + UiContext.rankingLiveSocket, false, true),
    url: UiContext.rankingLiveUrl,
    onRemove: (element) => { $(element).trigger('vjContentRemove'); },
    onNew: (element) => { $(element).trigger('vjContentNew'); },
  });
});
