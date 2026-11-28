import { ValidationError } from '../error';
import { ClassTimeScopeError, normalizedPayload, recordAuthorizedClass } from '../model/class_time';
import { getClassFlowTeacher } from '../model/classflow';
import domain from '../model/domain';
import workspace from '../model/workspace';

// The route authenticates the ClassFlow service. Authority to write a particular
// learner's record comes from the teacher's current roster on OneByOne.
export async function ingestClassFlowLesson(body: { sub?: string, lesson?: unknown }, now = new Date()) {
    if (typeof body?.sub !== 'string' || !/^[1-9]\d*$/.test(body.sub) || !Number.isSafeInteger(+body.sub)) {
        throw new ValidationError('sub');
    }
    const lesson = normalizedPayload(body.lesson, now);
    if (!/^classflow-lesson-[1-9]\d*-student-[1-9]\d*$/.test(lesson.externalId)) throw new ValidationError('externalId');
    const teacher = await getClassFlowTeacher(+body.sub);
    const pupil = teacher.students.find((s) => s.uid === lesson.uid);
    if (!pupil?.domainIds.includes(lesson.domainId)) throw new ClassTimeScopeError();
    const classroom = await domain.get(lesson.domainId);
    if (!classroom || classroom._id !== lesson.domainId) throw new ClassTimeScopeError();
    return recordAuthorizedClass(workspace.resolveDomainWorkspaceId(classroom), +body.sub, lesson, now);
}
