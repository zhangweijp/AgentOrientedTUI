export const RAW_PARTS = ['  ', '  const label = "&amp; <literal> 🧪";', '\r\n', ' \t', '\r\n', '\r\n'] as const;
export const AUTHOR_TABLE = '| A | B |\r\n| --- | --- |\r\n| a | b | c |\r\n\r\n';
export const DIAGRAM = 'flowchart TD\n  A --> B\n\n  B --> C';
export const FILES = {
    headers: ['样例 __raw__', '内容 &copy;'],
    literalName: '__init__.py',
    linkShapedName: 'report[old](draft).txt',
    entityName: '&copy;.txt',
    spacedTarget: 'docs/stock list.md',
    mixedTarget: 'docs/(old) &copy; A|B.md',
    mixedLabel: 'old [copy] &copy; A|B',
    literalUrls: 'www.example.test user@site.test https://site.test/x',
    pipeAndBackslashes: 'A\\|\\\\B',
    codeWithPipe: 'C|\\D',
} as const;
