/** B 站分区：番剧影视走频道页，其余走 /c/ 分区页 */
export const ZONES: [string, string][] = [
  ['番剧', 'anime/'], ['国创', 'guochuang/'], ['电影', 'movie/'], ['电视剧', 'tv/'], ['纪录片', 'documentary/'], ['综艺', 'variety/'],
  ['动画', 'c/douga/'], ['游戏', 'c/game/'], ['鬼畜', 'c/kichiku/'], ['音乐', 'c/music/'], ['舞蹈', 'c/dance/'], ['影视', 'c/cinephile/'],
  ['娱乐', 'c/ent/'], ['知识', 'c/knowledge/'], ['科技', 'c/tech/'], ['资讯', 'c/information/'], ['美食', 'c/food/'], ['生活', 'c/life/'],
  ['汽车', 'c/car/'], ['时尚', 'c/fashion/'], ['运动', 'c/sports/'], ['动物圈', 'c/animal/'], ['课堂', 'cheese/'], ['排行榜', 'v/popular/rank/all'],
];

export const MAX_PINNED_ZONES = 3;
