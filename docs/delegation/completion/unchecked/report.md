# Completion

TLC reached 28 states and 62 steps. The chart draws 9 states and 14 arrows.
The chart does not draw 34 steps that stay in one chart state.

## CurrentAtPublish breaks
The shortest path has 6 steps:
0. A と B の報告待ち
1. A の作業終了: A と B の報告待ち
2. A の報告を受信: B の報告待ち
3. B の報告を受信: 両方の報告が到着
4. 結果を要約: 掲載待ち
5. A に追加指示: A の再報告待ち
6. 元の会話に掲載: 旧版を誤って掲載

## Rules that hold
Types, AllRequired, NoDeadlock
