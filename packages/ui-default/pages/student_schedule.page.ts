import { NamedPage } from '../misc/Page';
import { bindStudentSchedule } from '../components/student_schedule';

export default new NamedPage('homepage', () => bindStudentSchedule(document));
