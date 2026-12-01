const explicitIntent = /记住|记着|记下来|记下(?:这个|这条)|忘记|忘掉|别记|别再|不要再|以后(?:都|就|请|别|不要|不用|不再|用)|下次(?:记得|别|不要|用)|我(?:一般|通常|平时)(?:会|都)?用|纠正|记错|说错|应该是|而不是|默认(?:用|改|设)|偏好|更喜欢|改用|只(?:能|用)|必须|禁止|习惯|\b(?:remember|forget|prefer)\b|from now on|going forward|always use|\bmake a note of\b|\b(?:switch|change|set|make)\s+(?:the\s+)?default\b|\b(?:do not|don[’']t|never)\s+(?:use|run|choose)\b|\b(?:i (?:usually|normally) use|should be|rather than)\b/iu;
const explicitCommand = /^(?:请[，,\s]*)?(?:记住|记着|记下来|记下(?:这个|这条)|忘记|忘掉|纠正记忆|remember\b|forget\b|make a note of\b)/iu;
const followupIntent = /这次|临时|以后|下次|别再|不要再|改用|纠正|忘记|忘掉|记错|上[条次]|继续|刚才|同样|还是那个|照旧|换一个|不对|\b(?:correct|correction|instead|forget|continue|previous|same|that one|as before|the other one|temporar\w*)\b/iu;
const workflowIntent = /工作流|流程|步骤|决策|决定|配置|设置|命令|脚本|文件|目录|项目|笔记|索引|部署|编译|安装|修复|方案|参数|版本|约定|规范|接着|继续|\b(?:workflow|procedure|steps|decision|decide|config\w*|settings?|commands?|scripts?|files?|director(?:y|ies)|project|notes?|deploy\w*|build|install|fix|migration|parameters?|version|convention|run|choose|switch|resume)\b/iu;
const operationalText = /^(?:\s*(?:please\s+)?use\s+\S|\s*(?:请)?使用\S)|(?:^|\s)(?:~?\/|\.\.?\/|[A-Za-z]:\\)\S|\b[\w-]+\.(?:md|json|ya?ml|toml|ini|conf|js|sh|py)\b|(?:^|\s)--[\w-]+|^\s*(?:git|npm|pnpm|yarn|pip|python3?|node|bash|gsettings|systemctl|docker|kubectl)\s+\S/iu;

export function memoryIntentOffset(text) {
    return String(text ?? '').search(explicitIntent);
}

export function hasExplicitMemoryIntent(text) {
    return memoryIntentOffset(String(text ?? '').normalize('NFKC')) >= 0;
}

export function hasExplicitMemoryCommand(text) {
    return explicitCommand.test(String(text ?? '').normalize('NFKC').trimStart());
}

export function isMemoryFollowup(text) {
    return followupIntent.test(String(text ?? '').normalize('NFKC'));
}

export function shouldCurateMemory(job) {
    if (job.learn === false || job.hasAttachments) return false;
    const text = String(job.userText ?? '').normalize('NFKC');
    if (job.hasExplicitMemoryIntent || memoryIntentOffset(text) >= 0) return true;
    if (job.observedToolActivity || job.toolEvidence?.length || job.toolEvidenceIncomplete) return true;
    if (job.allowlistedMemoryReferences?.length || job.memoryReferences?.length || job.taskProgress) return true;
    if (job.previousReferences?.length && isMemoryFollowup(text)) return true;
    return workflowIntent.test(text) || operationalText.test(text);
}
