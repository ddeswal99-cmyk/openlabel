import { render } from 'preact';
import App from './App';
import './styles.css';
import { installGlobalErrorLogging } from './log';

installGlobalErrorLogging();

render(<App />, document.getElementById('root')!);
